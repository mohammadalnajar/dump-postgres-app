import { randomBytes } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Transform, type TransformCallback } from 'node:stream'
import { setTimeout as sleep } from 'node:timers/promises'
import { AppError } from '../lib/errors.ts'
import { type ArchiveSource, openArchive, openSql } from './archive.ts'
import { baseEnv, type PgEnv, quoteIdent } from './connection.ts'
import { runSql } from './probe.ts'
import { feed, type PgProcess, PgProcessError, runPg, startPg } from './process.ts'
import type { ScanResult } from './sql-scanner.ts'
import type { PgTools } from './tools.ts'

export interface RestoreRequest {
  source: ArchiveSource
  tools: PgTools
  /** Points at the database to restore into. */
  env: PgEnv
  /** The version of that server. */
  serverMajor: number
  /** Restore owners, access rights, tablespaces and replication settings too. The server must have them. */
  ownership: boolean
  /** Drop what is in the backup from the database first. Only for the custom format. */
  replace?: boolean
  /** Stop at the first problem and undo everything. Without it, the caller judges the errors. */
  atomic: boolean
  /** Restore only what this table of contents lists. */
  toc?: string
  signal?: AbortSignal
  onProgress?: (fraction: number) => void
  onLine?: (line: string) => void
}

/** Settings that a newer pg_dump puts at the top of a backup, and the first version that knows them. */
const SETTING_SINCE: Record<string, number> = { transaction_timeout: 17 }

/** Restores a backup into an existing database. */
export async function restoreArchive(request: RestoreRequest): Promise<void> {
  const { source, tools, serverMajor } = request
  const unknown = Object.entries(SETTING_SINCE).filter(([, since]) => serverMajor < since)
  const leaveOut = unknown.map(([name]) => name)
  if (source.format === 'plain') return restoreSql(request, leaveOut)

  const selection: string[] = []
  if (request.replace) selection.push('--clean', '--if-exists')
  if (!request.ownership) {
    selection.push(
      '--no-owner',
      '--no-privileges',
      '--no-tablespaces',
      '--no-publications',
      '--no-subscriptions',
      '--no-security-labels',
    )
  }
  // This pg_restore would begin with a setting that the server refuses. In SQL text it can be left out.
  const asText = unknown.some(([, since]) => tools.major >= since)
  const start = () =>
    asText ? restoreSql(request, leaveOut, selection) : restoreDirectly(request, selection)
  if (request.toc === undefined) return start()

  const dir = await mkdtemp(join(tmpdir(), 'pgb-toc-'))
  try {
    const file = join(dir, 'list')
    await writeFile(file, request.toc, { mode: 0o600 })
    selection.push(`--use-list=${file}`)
    await start()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

async function restoreDirectly(request: RestoreRequest, selection: string[]): Promise<void> {
  const { source, tools, env, signal } = request
  // An empty --dbname makes pg_restore connect with PGDATABASE, which is taken literally.
  const args = ['--dbname=', '--no-password', '--verbose', ...selection]
  if (request.atomic) args.push('--single-transaction', '--exit-on-error')
  const restore = startPg({
    tools,
    program: 'pg_restore',
    args,
    env,
    input: await openArchive(source, { signal, onProgress: request.onProgress }),
    signal,
    onLine: request.onLine,
  })
  restore.stdout.resume()
  return finish(request, restore)
}

async function restoreSql(
  request: RestoreRequest,
  leaveOut: string[],
  selection: string[] = [],
): Promise<void> {
  const { source, tools, env, signal, onProgress } = request
  const problem = psqlProblem(tools)
  if (problem) throw new AppError(422, 'old-psql', problem)
  const args = [
    '--no-psqlrc',
    '--no-password',
    '--quiet',
    // The server chooses the language. What is left without warnings and notices are errors in all of
    // them, and with this setting they have a code by which they can be recognised.
    '--command=SET client_min_messages = error',
    '--set=VERBOSITY=verbose',
    '--file=-',
  ]
  if (request.atomic) args.push('--set=ON_ERROR_STOP=1', '--single-transaction')
  const { sql, finished } = await openSql(source, tools, { signal, onProgress }, selection)
  finished.catch((error) => sql.destroy(error))
  const guarded = sql.pipe(new SqlGuard([...leaveOut, 'client_min_messages']))
  sql.on('error', (error) => guarded.destroy(error))
  const restore = startPg({
    tools,
    program: 'psql',
    args,
    env,
    input: guarded,
    signal,
    // The line of the source code of PostgreSQL where an error was found helps nobody here.
    onLine: (line) => line.startsWith('LOCATION:  ') || request.onLine?.(line),
  })
  restore.stdout.resume()
  return finish(request, restore)
}

async function finish(request: RestoreRequest, restore: PgProcess): Promise<void> {
  const [fed, ended] = await Promise.allSettled([feed(restore.input!, restore.child.stdin!), restore.done])
  request.signal?.throwIfAborted()
  if (fed.status === 'rejected') {
    restore.child.kill('SIGTERM')
    throw fed.reason
  }
  if (ended.status === 'fulfilled') return
  // Exit code 1 only says "some statements failed". The caller has seen which ones.
  if (!request.atomic && ended.reason instanceof PgProcessError && ended.reason.exitCode === 1) return
  throw ended.reason
}

/** The table of contents of an archive, one object per line. */
export async function readToc(source: ArchiveSource, tools: PgTools, signal?: AbortSignal): Promise<string> {
  const input = await openArchive(source, { signal })
  const { stdout } = await runPg({
    tools,
    program: 'pg_restore',
    args: ['--list'],
    env: baseEnv(),
    input,
    signal,
  })
  return stdout
}

/**
 * Leaves out what a restore should not touch. Extensions belong to an
 * administrator, so they are never dropped, and neither is a schema that
 * exists already: other things may live in it.
 */
export function trimToc(toc: string, skip: { extensions: boolean; schemas: string[] }): string {
  return toc
    .split('\n')
    .filter((line) => {
      const entry = /^\d+; \d+ \d+ (.*)$/.exec(line)?.[1]
      if (entry === undefined) return true
      if (entry.startsWith('COMMENT - EXTENSION ')) return false
      if (entry.startsWith('EXTENSION - ')) return !skip.extensions
      return !skip.schemas.some((name) => entry.startsWith(`SCHEMA - ${name} `))
    })
    .join('\n')
}

/** Adds the extensions of a backup that the database does not have yet. */
export async function addExtensions(
  tools: PgTools,
  env: PgEnv,
  extensions: ScanResult['extensions'],
  signal?: AbortSignal,
): Promise<void> {
  const present = new Set<string>(
    JSON.parse(
      await runSql(tools, env, "SELECT coalesce(json_agg(extname), '[]') FROM pg_extension;", { signal }),
    ),
  )
  for (const { name, schema } of extensions) {
    if (present.has(name)) continue
    const place = schema ? ` WITH SCHEMA ${quoteIdent(schema)}` : ''
    const makeSchema =
      schema && schema !== 'pg_catalog' ? `CREATE SCHEMA IF NOT EXISTS ${quoteIdent(schema)};` : ''
    await runSql(
      tools,
      env,
      `${makeSchema} CREATE EXTENSION IF NOT EXISTS ${quoteIdent(name)}${place} CASCADE;`,
      {
        signal,
      },
    )
  }
}

export async function listSchemas(tools: PgTools, env: PgEnv, signal?: AbortSignal): Promise<string[]> {
  return JSON.parse(await runSql(tools, env, 'SELECT json_agg(nspname) FROM pg_namespace;', { signal }))
}

const TABLE_IDS_SQL = `
SELECT json_build_object(
  'busy', EXISTS (
    SELECT 1 FROM pg_stat_activity
    WHERE application_name = current_setting('application_name') AND pid <> pg_backend_pid()
  ),
  'ids', (
    SELECT count(*) || ' ' || coalesce(sum(c.oid::bigint), 0)
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('r', 'p') AND n.nspname <> 'information_schema' AND n.nspname NOT LIKE 'pg\\_%'
  )
);`

/**
 * Stands for the tables that exist now. A restore that replaces a database makes
 * them all anew, so this shows whether one that was cut off went through after
 * all. It waits until the server is done with other sessions of the same name.
 */
export async function tableIds(tools: PgTools, env: PgEnv): Promise<string> {
  for (let attempt = 1; attempt <= 20; attempt++) {
    const { busy, ids } = JSON.parse(await runSql(tools, env, TABLE_IDS_SQL, { timeoutMs: 15_000 }))
    if (!busy) return ids
    await sleep(500)
  }
  throw new Error('The server is still busy with it.')
}

/** The numbers are text, because some do not fit in a number of JavaScript. */
const COUNTERS_SQL = `
SELECT coalesce(json_agg(json_build_array(schemaname, sequencename, last_value::text)), '[]')
FROM pg_sequences WHERE last_value IS NOT NULL;`

/** How far the counters (sequences) are that give every new row its number. */
export const readCounters = (tools: PgTools, env: PgEnv, signal?: AbortSignal): Promise<string> =>
  runSql(tools, env, COUNTERS_SQL, { signal })

/**
 * Old rows bring the counters along as they were then. In a table that has newer
 * rows too, the next one would get a number that is taken. So a counter that is
 * lower than before goes back up. This is also needed when the rows were not
 * added after all: PostgreSQL undoes everything, but not a change to a counter.
 */
export async function raiseCounters(tools: PgTools, env: PgEnv, before: string): Promise<void> {
  await runSql(
    tools,
    env,
    `SELECT setval(format('%I.%I', schemaname, sequencename)::regclass, reached)
     FROM pg_sequences
     JOIN (
       SELECT old ->> 0 AS schemaname, old ->> 1 AS sequencename, (old ->> 2)::bigint AS reached
       FROM json_array_elements('${before.replaceAll("'", "''")}') old
     ) old USING (schemaname, sequencename)
     WHERE last_value IS NULL OR CASE WHEN increment_by > 0 THEN last_value < reached ELSE last_value > reached END;`,
  )
}

/** What can come before the first object of a backup: comments and settings, but never data. */
const TOP_LINE = /^(?:--.*|SET \w+ = .*;|SELECT pg_catalog\.set_config\(.*\);|\\restrict [A-Za-z0-9]+)?\r?\n$/

/**
 * A SQL file is run by psql, and psql has commands of its own: a line with
 * "\!" starts a shell command on this server. A backup should never contain
 * them, so psql is told to refuse all of them with \restrict and a random key.
 * pg_dump writes such a pair of lines too; those are taken out first.
 *
 * `leaveOut` names settings at the top of the file that the server does not know.
 */
export class SqlGuard extends Transform {
  readonly #key = randomBytes(24).toString('hex')
  readonly #leaveOut: string[]
  #start: Buffer | null = Buffer.alloc(0)
  #closing: Buffer | null = null
  #held = Buffer.alloc(0)

  constructor(leaveOut: string[] = []) {
    super()
    this.#leaveOut = leaveOut
  }

  override _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
    if (this.#start) {
      this.#start = Buffer.concat([this.#start, chunk])
      if (this.#start.length >= 4096) this.#open()
    } else {
      this.#pass(chunk)
    }
    callback()
  }

  override _flush(callback: TransformCallback): void {
    if (this.#start) this.#open()
    this.push(this.#held)
    this.push(`\n\\unrestrict ${this.#key}\n`)
    callback()
  }

  /** Goes through the lines at the top. Everything after them is passed on as it is. */
  #open(): void {
    const start = this.#start!
    this.#start = null
    // In latin1 one byte is one character, so nothing changes when it is written back.
    const text = start.toString('latin1')
    // Version 1 put a comment of several lines above some of its files.
    const comment = /^\/\*[\s\S]*?\*\/\r?\n/.exec(text)?.[0] ?? ''
    let top = `\\restrict ${this.#key}\n${comment}`
    let at = comment.length
    while (at < text.length) {
      const line = text.slice(at, text.indexOf('\n', at) + 1)
      if (!TOP_LINE.test(line)) break
      at += line.length
      const key = /^\\restrict (\w+)/.exec(line)?.[1]
      if (key) this.#closing = Buffer.from(`\n\\unrestrict ${key}`)
      else if (!this.#leaveOut.some((name) => line.startsWith(`SET ${name} = `))) top += line
    }
    this.push(top, 'latin1')
    this.#pass(start.subarray(at))
  }

  /** Removes the closing line, also when it is split over two chunks. */
  #pass(chunk: Buffer): void {
    if (!this.#closing) {
      this.push(chunk)
      return
    }
    let data = this.#held.length > 0 ? Buffer.concat([this.#held, chunk]) : chunk
    const at = data.indexOf(this.#closing)
    if (at !== -1) data = Buffer.concat([data.subarray(0, at), data.subarray(at + this.#closing.length)])
    const keep = Math.min(data.length, this.#closing.length - 1)
    this.push(data.subarray(0, data.length - keep))
    this.#held = Buffer.from(data.subarray(data.length - keep))
  }
}

/**
 * The first releases of August 2026. Older ones run commands that are hidden
 * behind \unrestrict (CVE-2026-18408). They also run the rows of a table as SQL
 * when the table could not be made (CVE-2026-6464), and rows can hold anything.
 */
const SAFE_SINCE: Record<number, number> = { 14: 24, 15: 19, 16: 15, 17: 11, 18: 6 }

/** Why this psql cannot be trusted with a SQL file, or null when it can. */
export function psqlProblem({ version }: Pick<PgTools, 'version'>): string | null {
  const [major = 0, minor = 0] = version.split('.').map((part) => Number.parseInt(part, 10))
  if (major >= 19 || minor >= (SAFE_SINCE[major] ?? Number.POSITIVE_INFINITY)) return null
  return `The PostgreSQL tools here (${version}) are too old for SQL files: text in such a file could run commands on this server. Update them first.`
}

/**
 * Creates an empty database next to the one that `env` points at. This cannot be
 * stopped halfway: the server would go on, and nobody would know of the database.
 */
export async function createDatabase(
  tools: PgTools,
  env: PgEnv,
  name: string,
  encoding: string | null,
): Promise<void> {
  const create = `CREATE DATABASE ${quoteIdent(name)} TEMPLATE template0`
  const known = encoding !== null && /^[A-Z0-9_]+$/i.test(encoding)
  const sql = known ? `${create} ENCODING '${encoding}'` : create
  try {
    await runSql(tools, env, `${sql};`, { timeoutMs: CREATE_TIMEOUT_MS })
  } catch (error) {
    if (!/encoding .* does not match locale/.test((error as Error).message)) throw error
    // The server's own locale only fits its own encoding. "C" fits all of them.
    await runSql(tools, env, `${sql} LC_COLLATE 'C' LC_CTYPE 'C';`, { timeoutMs: CREATE_TIMEOUT_MS })
  }
}

/** Before PostgreSQL 15, the server first writes everything that it holds in memory to its disk. */
const CREATE_TIMEOUT_MS = 10 * 60_000

/** Removes a database that a restore has made. */
export async function dropDatabase(
  tools: PgTools,
  env: PgEnv,
  name: string,
  serverMajor: number,
): Promise<void> {
  const drop = `DROP DATABASE IF EXISTS ${quoteIdent(name)}`
  try {
    await runSql(tools, env, `${drop};`)
  } catch (error) {
    if (serverMajor < 13) throw error
    // The server can still be busy with the last statement of a restore that was stopped. This ends
    // it. It is the second choice, because older versions refuse it to a normal user while they
    // tidy up in the database by themselves.
    await runSql(tools, env, `${drop} WITH (FORCE);`)
  }
}
