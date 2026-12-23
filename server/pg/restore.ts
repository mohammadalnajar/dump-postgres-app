import { randomBytes } from 'node:crypto'
import { Transform, type TransformCallback } from 'node:stream'
import { type ArchiveSource, openArchive, openSql } from './archive.ts'
import { type PgEnv, quoteIdent } from './connection.ts'
import { runSql } from './probe.ts'
import { feed, type PgProcess, PgProcessError, startPg } from './process.ts'
import type { PgTools } from './tools.ts'

export interface RestoreRequest {
  source: ArchiveSource
  tools: PgTools
  /** Points at the database to restore into. */
  env: PgEnv
  /** Restore owners and access rights too. Their roles must exist. */
  ownership: boolean
  /** Drop what is in the backup from the database first. */
  replace: boolean
  /** Stop at the first problem and undo everything. Off for test restores, which collect all problems. */
  atomic: boolean
  signal?: AbortSignal
  onProgress?: (fraction: number) => void
  onLine?: (line: string) => void
}

/** Restores a backup into an existing database. */
export async function restoreArchive(request: RestoreRequest): Promise<{ stderr: string }> {
  return request.source.format === 'plain' ? restoreSql(request) : restoreCustom(request)
}

async function restoreCustom(request: RestoreRequest): Promise<{ stderr: string }> {
  const { source, tools, env, signal } = request
  // An empty --dbname makes pg_restore connect with PGDATABASE, which is taken literally.
  const args = ['--dbname=', '--no-password', '--verbose']
  if (request.atomic) args.push('--single-transaction', '--exit-on-error')
  if (!request.ownership) args.push('--no-owner', '--no-privileges')
  if (request.replace) args.push('--clean', '--if-exists')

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

async function restoreSql(request: RestoreRequest): Promise<{ stderr: string }> {
  const { source, tools, env, signal } = request
  const args = ['--no-psqlrc', '--no-password', '--quiet', '--file=-']
  if (request.atomic) args.push('--set=ON_ERROR_STOP=1', '--single-transaction')
  const { sql, finished } = await openSql(source, tools, { signal, onProgress: request.onProgress })
  finished.catch((error) => sql.destroy(error))
  const guarded = sql.pipe(new MetaCommandGuard(understandsRestrict(tools.version)))
  sql.on('error', (error) => guarded.destroy(error))
  const restore = startPg({ tools, program: 'psql', args, env, input: guarded, signal, onLine: request.onLine })
  restore.stdout.resume()
  return finish(request, restore)
}

async function finish(request: RestoreRequest, restore: PgProcess): Promise<{ stderr: string }> {
  const [fed, ended] = await Promise.allSettled([feed(restore.input!, restore.child.stdin!), restore.done])
  request.signal?.throwIfAborted()
  if (fed.status === 'rejected') {
    restore.child.kill('SIGTERM')
    throw fed.reason
  }
  if (ended.status === 'fulfilled') return ended.value
  // In a test restore, exit code 1 only says "some statements failed"; the caller reads which ones.
  if (!request.atomic && ended.reason instanceof PgProcessError && ended.reason.exitCode === 1) {
    return { stderr: ended.reason.stderr }
  }
  throw ended.reason
}

/**
 * A SQL file is run by psql, and psql has commands of its own: a line with
 * "\!" starts a shell command on this server. A backup should never contain
 * them, so psql is told to refuse all of them with \restrict and a random key.
 * pg_dump writes such a pair of lines too; those are taken out first.
 */
export class MetaCommandGuard extends Transform {
  readonly #key = randomBytes(24).toString('hex')
  readonly #supported: boolean
  #start: Buffer | null = Buffer.alloc(0)
  #closing: Buffer | null = null
  #held = Buffer.alloc(0)

  constructor(supported: boolean) {
    super()
    this.#supported = supported
  }

  override _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
    if (this.#start) {
      this.#start = Buffer.concat([this.#start, chunk])
      if (this.#start.length >= 4096) this.#open()
      return callback()
    }
    this.#pass(chunk)
    callback()
  }

  override _flush(callback: TransformCallback): void {
    if (this.#start) this.#open()
    this.push(this.#held)
    if (this.#supported) this.push(`\n\\unrestrict ${this.#key}\n`)
    callback()
  }

  #open(): void {
    let text = this.#start!
    this.#start = null
    const found = /^\\restrict ([A-Za-z0-9]+)\r?\n/m.exec(text.toString('latin1', 0, 4096))
    if (found) {
      text = Buffer.concat([text.subarray(0, found.index), text.subarray(found.index + found[0].length)])
      this.#closing = Buffer.from(`\n\\unrestrict ${found[1]}`)
    }
    if (this.#supported) this.push(`\\restrict ${this.#key}\n`)
    this.#pass(text)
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

const RESTRICT_SINCE: Record<number, number> = { 13: 22, 14: 19, 15: 14, 16: 10, 17: 6 }

export function understandsRestrict(version: string): boolean {
  const [major = 0, minor = 0] = version.split('.').map(Number)
  return major >= 18 || minor >= (RESTRICT_SINCE[major] ?? Number.POSITIVE_INFINITY)
}

/** Creates an empty database next to the one that `env` points at. */
export async function createDatabase(
  tools: PgTools,
  env: PgEnv,
  name: string,
  encoding: string | null,
  signal?: AbortSignal,
): Promise<void> {
  const charset = encoding && /^[A-Z0-9_]+$/i.test(encoding) ? ` ENCODING '${encoding}'` : ''
  await runSql(tools, env, `CREATE DATABASE ${quoteIdent(name)} TEMPLATE template0${charset};`, { signal })
}

export async function dropDatabase(tools: PgTools, env: PgEnv, name: string): Promise<void> {
  await runSql(tools, env, `DROP DATABASE IF EXISTS ${quoteIdent(name)};`)
}
