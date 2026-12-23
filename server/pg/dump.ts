import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { type Readable, Transform, type TransformCallback } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { DumpOptions } from '../../shared/schemas.ts'
import type { TableInfo } from '../../shared/types.ts'
import { type PgEnv, quoteIdent } from './connection.ts'
import { encryptStream } from './encryption.ts'
import { startPg } from './process.ts'
import type { PgTools } from './tools.ts'

const LOCK_TIMEOUT_MS = 60_000

/**
 * pg_dump's arguments for a set of options.
 *
 * Every value is attached to its option with "=", and names are quoted, so
 * whatever a name looks like, it stays a name.
 */
export function dumpArgs(options: DumpOptions, toolMajor: number, extensions: string[] = []): string[] {
  const args = [
    '--no-password',
    '--verbose',
    `--lock-wait-timeout=${LOCK_TIMEOUT_MS}`,
    `--format=${options.format}`,
  ]
  if (options.compression === 'none') args.push('--compress=0')
  else if (options.compression === 'zstd' && toolMajor >= 16) args.push('--compress=zstd:3')
  else args.push('--compress=6')

  if (options.contents === 'schema') args.push('--schema-only')
  if (options.contents === 'data') args.push('--data-only')
  if (options.includeSchemas.length > 0) args.push('--strict-names')
  for (const name of options.includeSchemas) args.push(`--schema=${quoteIdent(name)}`)
  // With a choice of schemas, pg_dump leaves out all extensions, also those that the schemas need.
  if (toolMajor >= 14) for (const name of extensions) args.push(`--extension=${quoteIdent(name)}`)
  for (const name of options.excludeSchemas) args.push(`--exclude-schema=${quoteIdent(name)}`)
  for (const name of options.excludeTableData) args.push(`--exclude-table-data=${quoteTable(name)}`)
  if (!options.ownership) args.push('--no-owner', '--no-privileges')
  if (options.portable) {
    if (options.contents !== 'data') args.push('--clean', '--if-exists')
    if (options.contents !== 'schema') args.push('--column-inserts', '--rows-per-insert=100')
  }
  return args
}

/** "schema.table" as two quoted names. Only the first dot separates them. */
function quoteTable(name: string): string {
  const dot = name.indexOf('.')
  return dot === -1
    ? quoteIdent(name)
    : `${quoteIdent(name.slice(0, dot))}.${quoteIdent(name.slice(dot + 1))}`
}

export function dumpExtension(options: DumpOptions, encrypted: boolean): string {
  const base = options.format === 'custom' ? '.dump' : options.compression === 'none' ? '.sql' : '.sql.gz'
  return encrypted ? `${base}.age` : base
}

export interface DumpRequest {
  tools: PgTools
  env: PgEnv
  options: DumpOptions
  /** Extensions to include when only some schemas were chosen. */
  extensions: string[]
  /** Used to estimate progress. */
  tables: TableInfo[]
  file: string
  /** Public key to encrypt with, or null. */
  recipient: string | null
  signal: AbortSignal
  onProgress: (fraction: number) => void
  onLine: (line: string) => void
}

/** Streams pg_dump to a file, so the size of the database never matters for memory. */
export async function writeDump(request: DumpRequest): Promise<{ sizeBytes: number; sha256: string }> {
  const { tools, env, options, signal } = request
  const progress = new DumpProgress(request.tables, request.onProgress)
  const dump = startPg({
    tools,
    program: 'pg_dump',
    args: dumpArgs(options, tools.major, request.extensions),
    env,
    signal,
    onLine: (line) => {
      progress.line(line)
      request.onLine(line)
    },
  })

  const hash = createHash('sha256')
  let sizeBytes = 0
  const meter = new Transform({
    transform(chunk: Buffer, _encoding, callback: TransformCallback) {
      sizeBytes += chunk.length
      hash.update(chunk)
      progress.written(sizeBytes)
      callback(null, chunk)
    },
  })
  // "flush" puts the data on the disk before it counts as written.
  const file = createWriteStream(request.file, { flags: 'r+', flush: true })
  try {
    const output: Readable = request.recipient
      ? await encryptStream(dump.stdout, request.recipient)
      : dump.stdout
    const [written, ended] = await Promise.allSettled([pipeline(output, meter, file, { signal }), dump.done])
    if (written.status === 'rejected') dump.child.kill('SIGTERM')
    signal.throwIfAborted()
    // When the disk is full, pg_dump only sees a broken pipe. The write error is the real reason.
    if (written.status === 'rejected' && isWriteProblem(written.reason)) throw written.reason
    if (ended.status === 'rejected') throw ended.reason
    if (written.status === 'rejected') throw written.reason
  } finally {
    file.destroy()
  }
  return { sizeBytes, sha256: hash.digest('hex') }
}

const isWriteProblem = (error: unknown) =>
  ['ENOSPC', 'EDQUOT', 'EIO', 'EACCES', 'EROFS', 'EFBIG'].includes(
    (error as NodeJS.ErrnoException).code ?? '',
  )

/**
 * pg_dump does not report progress, but in verbose mode it names each table when
 * it starts on it. Together with the table sizes that gives a fair estimate.
 */
class DumpProgress {
  readonly #sizes = new Map<string, number>()
  readonly #total: number
  readonly #report: (fraction: number) => void
  #finished = 0
  #current = 0
  #bytes = 0
  #bytesAtStart = 0

  constructor(tables: TableInfo[], report: (fraction: number) => void) {
    // One page each, so that many empty tables still move the bar.
    for (const table of tables) this.#sizes.set(`${table.schema}.${table.name}`, Math.max(8192, table.bytes))
    this.#total = [...this.#sizes.values()].reduce((sum, size) => sum + size, 0)
    this.#report = report
  }

  line(line: string): void {
    const found = /dumping contents of table "(.+)"$/.exec(line)
    if (!found) return
    this.#finished += this.#current
    this.#current = this.#sizes.get(found[1]!.replaceAll('"', '')) ?? 8192
    this.#bytesAtStart = this.#bytes
    this.#update()
  }

  written(bytes: number): void {
    this.#bytes = bytes
    this.#update()
  }

  #update(): void {
    if (this.#total === 0) return
    // How much smaller a table gets in the backup, judged by the ones that are done.
    const ratio = this.#finished > 0 ? this.#bytesAtStart / this.#finished : 0.3
    const expected = Math.max(1, this.#current * ratio)
    const share = Math.min(0.95, (this.#bytes - this.#bytesAtStart) / expected)
    this.#report(Math.min(0.99, (this.#finished + this.#current * share) / this.#total))
  }
}
