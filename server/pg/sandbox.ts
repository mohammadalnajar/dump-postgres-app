import type { ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  chownSync,
  globSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { statfs } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { formatBytes, joinWords, plural } from '../../shared/format.ts'
import { errorMessage } from '../lib/errors.ts'
import { log } from '../lib/log.ts'
import type { ArchiveSource } from './archive.ts'
import { baseEnv, type PgEnv, quoteIdent } from './connection.ts'
import { runSql } from './probe.ts'
import { PgProcessError, runPg, startPg } from './process.ts'
import { psqlProblem, restoreArchive } from './restore.ts'
import { readErrors } from './restore-errors.ts'
import type { ScanResult } from './sql-scanner.ts'
import { majorOf, type PgTools, type Toolbox } from './tools.ts'

const START_TIMEOUT = 60_000
const MARGIN = 200_000_000

export type TestOutcome =
  | {
      outcome: 'restorable'
      message: string
      tables: number
      rows: number
      serverVersion: string
      notes: string[]
    }
  | { outcome: 'failed'; message: string; notes: string[] }
  /** Nothing is known to be wrong, but the test could not be done here. */
  | { outcome: 'skipped'; message: string; notes: string[] }

export interface TestRequest {
  source: ArchiveSource
  /** What reading the file back found in it. */
  scan: ScanResult
  contents: 'all' | 'schema' | 'data'
  /** Only some schemas were chosen, so references to the others lead nowhere. */
  partial: boolean
  serverVersion: string | null
  encoding: string | null
  /** Size of the original database, to check the disk first. */
  databaseBytes: number | null
  fileBytes: number
  signal?: AbortSignal
  onProgress?: (fraction: number) => void
  onLine?: (line: string) => void
}

/** Why test restores cannot run on this machine, or null when they can. */
export function sandboxProblem(toolbox: Toolbox): string | null {
  if (!toolbox.sandbox) {
    return 'No complete PostgreSQL server is installed here, only the client tools. The Docker image includes one.'
  }
  if (process.getuid?.() === 0 && !unprivilegedUser()) {
    return 'The app runs as root, and there is no other user to run the temporary server as.'
  }
  return null
}

/**
 * Proves that a backup can be restored, by doing it: a temporary PostgreSQL
 * server is started on this machine, the backup is restored into it, the rows
 * are counted, and everything is thrown away.
 *
 * The temporary server has no network port, only a socket in a private folder.
 * The backup is restored by a role without special rights. SQL that hides in a
 * backup can therefore not read files or start programs on this machine.
 */
export async function testRestore(toolbox: Toolbox, dir: string, request: TestRequest): Promise<TestOutcome> {
  const tools = toolbox.sandbox
  const problem = sandboxProblem(toolbox)
  if (!tools || problem) return skip(problem ?? 'Test restores are not available here.')
  if (request.contents === 'data')
    return skip('This backup has data only, so there are no tables to restore it into.')
  const source = majorOf(request.serverVersion)
  if (source && source > tools.major) {
    return skip(
      `The test server is PostgreSQL ${tools.major}, older than the PostgreSQL ${source} this backup comes from.`,
    )
  }

  const oldTools = request.source.format === 'plain' ? psqlProblem(tools) : null
  if (oldTools) return skip(oldTools)
  if (!isOurs(dir)) {
    return skip(`The folder ${dir} belongs to another user of this machine. Set SANDBOX_DIR to another one.`)
  }
  const needed = (request.databaseBytes ?? request.fileBytes * 6) * 1.5 + MARGIN
  const disk = await statfs(dir)
  const free = disk.bavail * disk.bsize
  if (free < needed) {
    return skip(
      `A test restore needs about ${formatBytes(needed)} of disk space, and ${formatBytes(free)} is free.`,
    )
  }

  let server: Sandbox
  try {
    server = await Sandbox.start(tools, dir, request)
  } catch (error) {
    request.signal?.throwIfAborted()
    return skip(`The temporary PostgreSQL server did not start: ${errorMessage(error)}`)
  }
  try {
    return await server.test(request)
  } catch (error) {
    request.signal?.throwIfAborted()
    const reason = error instanceof PgProcessError ? error.stderr : errorMessage(error)
    if (server.isRunning && !SHORTAGE.test(reason)) throw error
    return skip(
      'The temporary PostgreSQL server stopped halfway. Usually this machine has too little memory.',
    )
  } finally {
    await server.stop()
  }
}

/**
 * The folder may be in a place where every user of the machine can write. One
 * that somebody else put there, or a link to elsewhere, must not be used.
 */
function isOurs(dir: string): boolean {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const { uid } = lstatSync(dir)
  return uid === process.getuid?.() || uid === unprivilegedUser()?.uid
}

const skip = (message: string): TestOutcome => ({ outcome: 'skipped', message, notes: [] })

/** Removes what a crash left behind. Called once at start-up, before any test can run. */
export function cleanSandboxes(dir: string): void {
  for (const path of globSync(join(dir, 'test-*'))) {
    try {
      rmSync(path, { recursive: true, force: true })
    } catch (error) {
      log.warn('could not remove an old test server', { path, reason: (error as Error).message })
    }
  }
}

class Sandbox {
  readonly #tools: PgTools
  readonly #home: string
  readonly #sockets: string
  readonly #server: ChildProcess
  readonly #ended: Promise<unknown>
  readonly #admin: PgEnv
  readonly #restorer: PgEnv

  private constructor(parts: {
    tools: PgTools
    home: string
    sockets: string
    server: ChildProcess
    ended: Promise<unknown>
    admin: PgEnv
    restorer: PgEnv
  }) {
    this.#tools = parts.tools
    this.#home = parts.home
    this.#sockets = parts.sockets
    this.#server = parts.server
    this.#ended = parts.ended
    this.#admin = parts.admin
    this.#restorer = parts.restorer
  }

  static async start(tools: PgTools, dir: string, request: TestRequest): Promise<Sandbox> {
    const { signal } = request
    const user = process.getuid?.() === 0 ? unprivilegedUser() : undefined
    const home = mkdtempSync(join(dir, 'test-'))
    // Socket paths may have about 100 characters, so this folder sits directly in /tmp.
    const sockets = mkdtempSync(join(tmpdir(), 'pgb-'))
    const data = join(home, 'data')
    const passwordFile = join(home, 'password')
    const password = randomBytes(24).toString('hex')
    const restorerPassword = randomBytes(24).toString('hex')
    let server: ChildProcess | undefined
    try {
      writeFileSync(passwordFile, password, { mode: 0o600 })
      if (user) {
        chownSync(dir, user.uid, user.gid)
        for (const path of [home, sockets, passwordFile]) chownSync(path, user.uid, user.gid)
      }
      await runPg({
        tools,
        program: 'initdb',
        args: [
          `--pgdata=${data}`,
          '--username=postgres',
          `--pwfile=${passwordFile}`,
          '--auth=scram-sha-256',
          '--encoding=UTF8',
          '--no-sync',
          '--no-instructions',
          ...(tools.major >= 17
            ? ['--locale=C', '--locale-provider=builtin', '--builtin-locale=C.UTF-8']
            : ['--no-locale']),
        ],
        env: baseEnv(),
        signal,
        user,
      })
      const started = startPg({
        tools,
        program: 'postgres',
        args: ['-D', data, '-k', sockets, ...SERVER_SETTINGS.flatMap((setting) => ['-c', setting])],
        env: baseEnv(),
        user,
      })
      server = started.child
      started.stdout.resume()

      const connect = (username: string, secret: string, dbname: string): PgEnv => ({
        ...baseEnv(),
        PGHOST: sockets,
        PGUSER: username,
        PGPASSWORD: secret,
        PGDATABASE: dbname,
        PGCONNECT_TIMEOUT: '10',
      })
      const admin = connect('postgres', password, 'postgres')
      await untilReady(tools, admin, started.done, signal)

      const charset = request.encoding && /^[A-Z0-9_]+$/i.test(request.encoding) ? request.encoding : 'UTF8'
      // The builtin C.UTF-8 locale only fits UTF-8; other encodings need the plain C locale.
      const locale = charset === 'UTF8' || tools.major < 17 ? '' : " LOCALE_PROVIDER libc LOCALE 'C'"
      await runSql(
        tools,
        admin,
        `CREATE ROLE restorer LOGIN PASSWORD '${restorerPassword}';
         CREATE DATABASE restored OWNER restorer TEMPLATE template0 ENCODING '${charset}'${locale};`,
        { signal },
      )
      return new Sandbox({
        tools,
        home,
        sockets,
        server,
        ended: started.done.catch(() => {}),
        admin: connect('postgres', password, 'restored'),
        restorer: connect('restorer', restorerPassword, 'restored'),
      })
    } catch (error) {
      server?.kill('SIGQUIT')
      rmSync(home, { recursive: true, force: true })
      rmSync(sockets, { recursive: true, force: true })
      throw error
    }
  }

  get isRunning(): boolean {
    return this.#server.exitCode === null && this.#server.signalCode === null
  }

  async test(request: TestRequest): Promise<TestOutcome> {
    const { scan, signal } = request
    const missing = await this.#prepareExtensions(scan.extensions, signal)
    if (missing.length > 0) {
      return skip(
        `This backup uses the ${missing.length === 1 ? 'extension' : 'extensions'} ${joinWords(missing)}, which cannot be used in the test server.`,
      )
    }

    const errors: string[] = []
    await restoreArchive({
      source: request.source,
      tools: this.#tools,
      env: this.#restorer,
      serverMajor: this.#tools.major,
      ownership: false,
      replace: false,
      atomic: false,
      signal,
      onProgress: request.onProgress,
      onLine: (line) => {
        if (/error:/i.test(line)) errors.push(line)
        request.onLine?.(line)
      },
    })
    const { problems, denied, notes } = readErrors(errors, request.partial)
    if (denied.length > 0)
      notes.push(`Skipped ${plural(denied.length, 'statement')} that only an administrator may run.`)
    const shortage = problems.find((problem) => SHORTAGE.test(problem))
    if (shortage) return { ...skip(`This machine could not finish the test: ${shortage}`), notes }
    const counted = JSON.parse(
      await runSql(this.#tools, this.#admin, COUNT_SQL, { signal, timeoutMs: 6 * 3_600_000 }),
    ) as { tables: number; rows: number }

    if (problems.length > 0) {
      const message = `PostgreSQL ${this.#tools.major} reported ${plural(problems.length, 'error')}. The first one: ${problems[0]}`
      // Something that needs an administrator may have caused the rest, so this proves nothing either way.
      return denied.length > 0
        ? { ...skip(`The test could not be completed. ${message}`), notes }
        : { outcome: 'failed', message, notes }
    }
    if (counted.tables !== scan.tables || (scan.ownRows !== null && counted.rows !== scan.ownRows)) {
      const inFile = `${plural(scan.tables, 'table')} and ${scan.ownRows === null ? 'their rows' : plural(scan.ownRows, 'row')}`
      return {
        outcome: 'failed',
        message: `The backup has ${inFile}, but ${plural(counted.tables, 'table')} and ${plural(counted.rows, 'row')} arrived.`,
        notes,
      }
    }
    return {
      outcome: 'restorable',
      message: `Restored ${plural(counted.tables, 'table')} with ${plural(counted.rows, 'row')} into a temporary PostgreSQL ${this.#tools.major} server.`,
      tables: counted.tables,
      rows: counted.rows,
      serverVersion: this.#tools.version,
      notes,
    }
  }

  /** Extensions need an administrator, so they are created up front. Returns the ones that cannot be used here. */
  async #prepareExtensions(wanted: ScanResult['extensions'], signal?: AbortSignal): Promise<string[]> {
    if (wanted.length === 0) return []
    const available = new Set<string>(
      JSON.parse(
        await runSql(this.#tools, this.#admin, 'SELECT json_agg(name) FROM pg_available_extensions;', {
          signal,
        }),
      ),
    )
    const missing = wanted.filter(({ name }) => !available.has(name)).map(({ name }) => name)
    if (missing.length > 0) return missing
    for (const { name, schema } of wanted) {
      const where = schema ? ` WITH SCHEMA ${quoteIdent(schema)}` : ''
      const makeSchema = schema
        ? `CREATE SCHEMA IF NOT EXISTS ${quoteIdent(schema)}; GRANT ALL ON SCHEMA ${quoteIdent(schema)} TO restorer;`
        : ''
      try {
        await runSql(
          this.#tools,
          this.#admin,
          `${makeSchema} CREATE EXTENSION IF NOT EXISTS ${quoteIdent(name)}${where} CASCADE;`,
          { signal },
        )
      } catch {
        // It is listed, but something it needs is not installed, such as Python for plpython3u.
        signal?.throwIfAborted()
        missing.push(name)
      }
    }
    return missing
  }

  async stop(): Promise<void> {
    // SIGQUIT stops the server at once. Its data is thrown away, so there is nothing to finish.
    this.#server.kill('SIGQUIT')
    const force = setTimeout(() => this.#server.kill('SIGKILL'), 10_000)
    await this.#ended
    clearTimeout(force)
    rmSync(this.#home, { recursive: true, force: true })
    rmSync(this.#sockets, { recursive: true, force: true })
  }
}

/** Really reads every row, which also shows that the restored tables can be read. */
const COUNT_SQL = `
CREATE FUNCTION pg_temp.count_rows(OUT tables bigint, OUT total bigint) LANGUAGE plpgsql AS $$
DECLARE
  entry regclass;
  found bigint;
BEGIN
  tables := 0;
  total := 0;
  FOR entry IN
    SELECT c.oid FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('r', 'p') AND n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema'
      AND NOT EXISTS (
        SELECT 1 FROM pg_depend x WHERE x.classid = 'pg_class'::regclass AND x.objid = c.oid AND x.deptype = 'e'
      )
  LOOP
    EXECUTE format('SELECT count(*) FROM ONLY %s', entry) INTO found;
    tables := tables + 1;
    total := total + found;
  END LOOP;
END $$;
SELECT json_build_object('tables', tables, 'rows', total) FROM pg_temp.count_rows();`

/** Errors that are about this machine and not about the backup. */
const SHORTAGE =
  /No space left on device|out of (shared )?memory|Cannot allocate memory|closed the connection unexpectedly|connection to server was lost|crash of another server process|the database system is /

/** Fast rather than safe: a crash only costs a test that can be repeated. */
const SERVER_SETTINGS = [
  // No network port at all, only the socket in a private folder.
  'listen_addresses=',
  'unix_socket_permissions=0700',
  'fsync=off',
  'synchronous_commit=off',
  'full_page_writes=off',
  'wal_level=minimal',
  'max_wal_senders=0',
  'max_wal_size=1GB',
  'autovacuum=off',
  'max_connections=20',
  'shared_buffers=64MB',
  'maintenance_work_mem=64MB',
  // Leaves the other processors to the real work, and needs no shared memory, which containers have little of.
  'max_parallel_workers_per_gather=0',
  'max_parallel_maintenance_workers=0',
  'jit=off',
  'log_min_messages=fatal',
  'log_min_error_statement=panic',
]

async function untilReady(
  tools: PgTools,
  env: PgEnv,
  ended: Promise<unknown>,
  signal?: AbortSignal,
): Promise<void> {
  let failure: Error | undefined
  ended.catch((error) => {
    failure = error
  })
  const deadline = Date.now() + START_TIMEOUT
  while (true) {
    signal?.throwIfAborted()
    if (failure) throw failure
    try {
      await runSql(tools, env, 'SELECT 1;', { signal, timeoutMs: 10_000 })
      return
    } catch (error) {
      if (Date.now() > deadline) throw error
      await sleep(100)
    }
  }
}

/** PostgreSQL refuses to run as root, so a root-owned app starts it as another user. */
function unprivilegedUser(): { uid: number; gid: number } | undefined {
  try {
    const entries = readFileSync('/etc/passwd', 'utf8').split('\n')
    for (const name of ['postgres', 'nobody']) {
      const fields = entries.find((entry) => entry.startsWith(`${name}:`))?.split(':')
      if (fields?.[2] && fields[3]) return { uid: Number(fields[2]), gid: Number(fields[3]) }
    }
  } catch {
    // Not a system with /etc/passwd.
  }
  return undefined
}
