import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { PassThrough, type Readable, Transform, type TransformCallback } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGunzip } from 'node:zlib'
import { AppError, errorMessage } from '../lib/errors.ts'
import { baseEnv } from './connection.ts'
import { decryptStream } from './encryption.ts'
import { feed, PgProcessError, startPg } from './process.ts'
import { type ScanResult, SqlScanner } from './sql-scanner.ts'
import type { PgTools } from './tools.ts'

/** A backup file on disk and what is needed to read it. */
export interface ArchiveSource {
  path: string
  format: 'custom' | 'plain' | 'tar'
  compression: string
  encrypted: boolean
  identity: string | null
}

export interface ReadOptions {
  signal?: AbortSignal
  /** Called with 0 to 1 while the file is being read. */
  onProgress?: (fraction: number) => void
  /** Receives the checksum of the file as it is on disk. */
  onChecksum?: (sha256: string) => void
}

/** Opens a backup as the program that wrote it left it: decrypted, but still compressed. */
export async function openArchive(source: ArchiveSource, options: ReadOptions = {}): Promise<Readable> {
  const { size } = await stat(source.path)
  const hash = options.onChecksum ? createHash('sha256') : null
  let read = 0
  const meter = new Transform({
    transform(chunk: Buffer, _encoding, callback: TransformCallback) {
      read += chunk.length
      hash?.update(chunk)
      options.onProgress?.(size === 0 ? 1 : read / size)
      callback(null, chunk)
    },
    flush(callback: TransformCallback) {
      if (hash) options.onChecksum?.(hash.digest('hex'))
      callback()
    },
  })
  const file = createReadStream(source.path, { highWaterMark: 256 * 1024 })
  // pipeline() rather than pipe(): an error on one side must reach the reader on the other.
  pipeline(file, meter, { signal: options.signal }).catch((error) => meter.destroy(error))
  return source.encrypted ? decryptStream(meter, source.identity) : meter
}

/**
 * The backup as SQL text. `finished` rejects when the file turned out to be
 * damaged. For an archive, `selection` holds options of pg_restore.
 */
export async function openSql(
  source: ArchiveSource,
  tools: PgTools,
  options: ReadOptions = {},
  selection: string[] = [],
): Promise<{ sql: Readable; finished: Promise<void> }> {
  const archive = await openArchive(source, options)
  const sql = new PassThrough({ highWaterMark: 256 * 1024 })
  if (source.format === 'plain') {
    const steps = source.compression === 'none' ? [archive, sql] : [archive, createGunzip(), sql]
    return { sql, finished: pipeline(steps as [Readable, PassThrough], { signal: options.signal }) }
  }
  const restore = startPg({
    tools,
    program: 'pg_restore',
    args: ['--file=-', ...selection],
    env: baseEnv(),
    input: archive,
    signal: options.signal,
  })
  const finished = Promise.all([
    feed(archive, restore.child.stdin!, true),
    pipeline(restore.stdout, sql),
    restore.done,
  ]).then(() => {})
  return { sql, finished }
}

const DAMAGED_HINT = 'Do not count on this file. Make a new backup, and check the disk it is stored on.'

/** Not every failure is the fault of the file. These say nothing about what is in it. */
function throwIfUnreadable(error: unknown): void {
  if (error instanceof PgProcessError) {
    // pg_restore crashes on some damaged files (SIGSEGV). Only a stop from outside says nothing.
    if (error.signal !== 'SIGKILL' && error.signal !== 'SIGTERM') return
    throw new AppError(503, 'stopped', `${error.program} was stopped by the system while it read the file.`, {
      hint: 'The server may have run out of memory. This says nothing about the backup. Try again.',
      cause: error,
    })
  }
  const { code, syscall } = error as NodeJS.ErrnoException
  // A disk that cannot read its own data (EIO) means a damaged file. So does a program that
  // stops listening halfway (a failed write).
  if (!syscall || syscall === 'write' || code === 'EIO') return
  if (syscall.startsWith('spawn')) throw error
  const isGone = code === 'ENOENT'
  throw new AppError(
    isGone ? 410 : 503,
    isGone ? 'file-gone' : 'unreadable',
    isGone ? 'The file of this backup is not there.' : `The file could not be opened: ${errorMessage(error)}`,
    {
      hint: 'Check that the disk with the backups is connected, and that this app may read it.',
      cause: error,
    },
  )
}

/**
 * Reads the whole backup back from disk: every byte is decrypted, unpacked and
 * converted to SQL. This finds files that are cut off or damaged. It does not
 * prove that PostgreSQL accepts the result; the test restore does that.
 */
export async function checkArchive(
  source: ArchiveSource,
  tools: PgTools,
  expectedSha256: string | null,
  options: ReadOptions = {},
): Promise<ScanResult & { sha256: string }> {
  let sha256 = ''
  const scanner = new SqlScanner()
  try {
    const { sql, finished } = await openSql(source, tools, {
      ...options,
      onChecksum: (value) => {
        sha256 = value
      },
    })
    finished.catch((error) => sql.destroy(error))
    for await (const chunk of sql) scanner.push(chunk as Buffer)
    await finished
  } catch (error) {
    options.signal?.throwIfAborted()
    if (error instanceof AppError) throw error
    throwIfUnreadable(error)
    const reason = error instanceof PgProcessError ? lastLine(error.message) : (error as Error).message
    throw new AppError(422, 'damaged', `The file is damaged: ${reason}`, { hint: DAMAGED_HINT, cause: error })
  }
  if (expectedSha256 && sha256 !== expectedSha256) {
    throw new AppError(
      422,
      'changed',
      'The file is not the one that was written: its checksum has changed.',
      {
        hint: DAMAGED_HINT,
      },
    )
  }
  const result = scanner.finish()
  if (!result.complete && !result.navicat) {
    throw new AppError(422, 'incomplete', 'The file is incomplete: the end of the dump is missing.', {
      hint: DAMAGED_HINT,
    })
  }
  return { ...result, sha256 }
}

const lastLine = (text: string) =>
  (text.trim().split('\n').at(-1) ?? '').replace(/^pg_restore: (error: )?/, '').slice(0, 300)
