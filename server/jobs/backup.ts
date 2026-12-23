import { open, rename, rm } from 'node:fs/promises'
import { dirname } from 'node:path'
import { formatBytes, formatContents, formatDuration, plural } from '../../shared/format.ts'
import { hasOnlyRows } from '../../shared/options.ts'
import type { DumpOptions } from '../../shared/schemas.ts'
import type { RunStep, TableInfo } from '../../shared/types.ts'
import { type BackupRow, contentsOf, isPartial, partialPath, readContents } from '../data/backups.ts'
import type { DatabaseRow } from '../data/databases.ts'
import { retentionOf } from '../data/schedules.ts'
import { AppError, errorMessage } from '../lib/errors.ts'
import { newId } from '../lib/ids.ts'
import { checkArchive } from '../pg/archive.ts'
import { type PgEnv, pgEnv } from '../pg/connection.ts'
import { dumpExtension, writeDump } from '../pg/dump.ts'
import { contextOf } from '../pg/errors.ts'
import { extensionsFor, listTables, type Probe, probe } from '../pg/probe.ts'
import { testRestore } from '../pg/sandbox.ts'
import type { ScanResult } from '../pg/sql-scanner.ts'
import type { PgTools } from '../pg/tools.ts'
import type { Services } from '../services.ts'
import { cleanUp } from './clean-up.ts'
import { copyOffsite } from './copy.ts'
import type { Job } from './job.ts'

const LEAST_FREE = 100_000_000

export interface BackupInput {
  options: DumpOptions
  testRestore: boolean
  offsite: boolean
  note: string | null
}

export const backupSteps = (input: BackupInput, scheduled: boolean): RunStep[] => [
  { key: 'connect', status: 'pending' },
  { key: 'dump', status: 'pending' },
  { key: 'check', status: 'pending' },
  ...(input.testRestore ? [{ key: 'test', status: 'pending' } as const] : []),
  ...(input.offsite ? [{ key: 'offsite', status: 'pending' } as const] : []),
  ...(scheduled ? [{ key: 'clean', status: 'pending' } as const] : []),
]

export async function backup(job: Job, services: Services): Promise<string> {
  const { run } = job
  const input = JSON.parse(run.input) as BackupInput
  const database = services.databases.require(run.database_id ?? '')

  const source = await job.step('connect', (say) => connect(job, services, database, say))
  const dump = await job.step('dump', (say) => dumpToFile(job, services, source, input.options, say))
  const { row, scan } = await job.step('check', (say) =>
    register(job, services, source, dump, input.note, say),
  )
  job.setBackup(row.id)

  if (input.testRestore) await test(job, services, row, scan)
  if (input.offsite) {
    await job.step('offsite', async (say) => {
      try {
        say(await copyOffsite(services, row, job.signal, (fraction) => job.progress(fraction)))
      } catch (error) {
        job.signal.throwIfAborted()
        job.warn(`The backup is fine, but it could not be copied off-site. ${errorMessage(error)}`)
      }
    })
  }

  const schedule = run.schedule_id ? services.schedules.find(run.schedule_id) : undefined
  if (schedule) {
    await job.step('clean', async (say) => {
      const shrunk = suddenlySmaller(services.backups.recentSizes(row), row.size_bytes)
      if (shrunk) {
        job.warn(
          `This backup is only ${formatBytes(row.size_bytes)}, while the ones before it were about ${formatBytes(shrunk)}. Old backups were kept. Check whether data is missing.`,
        )
        return
      }
      const result = await cleanUp(services, schedule.id, retentionOf(schedule))
      say(
        result.deleted === 0
          ? 'No old backup had to go.'
          : `Deleted ${plural(result.deleted, 'old backup')} and freed ${formatBytes(result.bytes)}.`,
      )
      for (const problem of result.problems) job.warn(problem)
    })
  }

  const tested = services.backups.require(row.id).verification === 'restorable'
  return `Backed up ${formatContents(scan)} into ${formatBytes(row.size_bytes)}.${tested ? ' Restoring it worked.' : ''}`
}

export interface Source {
  database: DatabaseRow
  env: PgEnv
  info: Probe
  tools: PgTools
  tables: TableInfo[]
}

export async function connect(
  job: Job,
  services: Services,
  database: DatabaseRow,
  say: (detail: string) => void,
): Promise<Source> {
  const { config, databases, toolbox } = services
  const target = databases.target(database)
  job.context = contextOf(target)
  const env = pgEnv(target, config.dataDir)
  const info = await probe(toolbox, env, job.signal)
  databases.remember(database.id, info.version, info.sizeBytes)
  const tools = toolbox.forServer(info.major)
  const tables = await listTables(tools, env, job.signal)
  say(
    `PostgreSQL ${info.version}, ${formatBytes(info.sizeBytes)}, ${plural(tables.length, 'table')}. The connection is ${info.encrypted ? 'encrypted' : 'not encrypted'}.`,
  )
  return { database, env, info, tools, tables }
}

export interface Dump {
  /** Still has ".partial" at the end, until it has been read back. */
  path: string
  sizeBytes: number
  sha256: string
  options: DumpOptions
  encrypted: boolean
  startedAt: number
}

export async function dumpToFile(
  job: Job,
  services: Services,
  source: Source,
  options: DumpOptions,
  say: (detail: string) => void,
): Promise<Dump> {
  const { backups, settings } = services
  await requireSpace(services, source.database.id, options)
  const { enabled, recipient } = settings.get('encryption')
  const encrypted = enabled && recipient !== null
  const startedAt = Date.now()
  const path = backups.newPath(source.database.name, dumpExtension(options, encrypted), startedAt)
  const partial = partialPath(backups.file({ path }))
  try {
    const written = await writeDump({
      tools: source.tools,
      env: source.env,
      options,
      extensions:
        options.includeSchemas.length > 0 && options.contents !== 'data'
          ? await extensionsFor(source.tools, source.env, options.includeSchemas, job.signal)
          : [],
      tables: options.contents === 'schema' ? [] : source.tables,
      file: partial,
      recipient: encrypted ? recipient : null,
      signal: job.signal,
      onProgress: (fraction) => job.progress(fraction),
      onLine: (line) => job.log(line),
    })
    say(
      `Wrote ${formatBytes(written.sizeBytes)} in ${formatDuration(Date.now() - startedAt)} with pg_dump ${source.tools.version}${encrypted ? ', encrypted' : ''}.`,
    )
    return { path, ...written, options, encrypted, startedAt }
  } catch (error) {
    // A failed backup must never look like a backup.
    await rm(partial, { force: true })
    throw error
  }
}

/** Reads the new file back, and only then gives it its real name and a place in the list. */
export async function register(
  job: Job,
  services: Services,
  source: Source,
  dump: Dump,
  note: string | null,
  say: (detail: string) => void,
): Promise<{ row: BackupRow; scan: ScanResult }> {
  const { backups, settings } = services
  const { run } = job
  const file = backups.file(dump)
  const partial = partialPath(file)
  const row: BackupRow = {
    id: newId('bak'),
    database_id: source.database.id,
    database_name: source.database.name,
    // A schedule can be deleted while its backup is being made.
    schedule_id: run.schedule_id && services.schedules.find(run.schedule_id) ? run.schedule_id : null,
    schedule_name: run.schedule_name,
    run_id: run.id,
    origin: 'app',
    path: dump.path,
    local: 1,
    format: dump.options.format,
    compression: dump.options.compression,
    encrypted: dump.encrypted ? 1 : 0,
    size_bytes: dump.sizeBytes,
    sha256: dump.sha256,
    server_version: source.info.version,
    tool_version: source.tools.version,
    encoding: source.info.encoding,
    contents: null,
    pinned: 0,
    note,
    verification: 'intact',
    verification_detail: null,
    verified_at: null,
    offsite_key: null,
    offsite_at: null,
    created_at: dump.startedAt,
  }
  try {
    const identity = settings.identities()
    const scan = await checkArchive(backups.source(row, identity, partial), source.tools, dump.sha256, {
      signal: job.signal,
      onProgress: (fraction) => job.progress(fraction),
    })
    row.contents = contentsOf(scan, dump.options)
    row.verification_detail = JSON.stringify({
      message: intactMessage(scan),
      tables: scan.tables,
      rows: scan.rows,
    })
    row.verified_at = Date.now()
    await rename(partial, file)
    await syncFolder(dirname(file))
    backups.insert(row)
    await backups.writeManifest(row, source.database)
    services.bus.emit({ type: 'changed', topics: ['backups', 'databases'] })
    say(intactMessage(scan))
    return { row, scan }
  } catch (error) {
    await rm(partial, { force: true })
    throw error
  }
}

export const intactMessage = (scan: ScanResult): string =>
  `Read the whole file back: ${formatContents(scan)}, nothing damaged.`

/** Restores a backup as a test, as one step of a run, and records what came of it. */
export async function test(
  job: Job,
  services: Services,
  row: BackupRow,
  scan: ScanResult,
  path?: string,
): Promise<'restorable' | 'skipped'> {
  // Nobody can change these, so they are not worth a warning every night.
  const pointless = scan.navicat
    ? 'Not restored as a test: that would not show whether version 1 changed the data.'
    : hasOnlyRows(readContents(row))
      ? 'Not restored as a test: this backup has only rows, and no tables to put them in.'
      : null
  if (pointless) {
    job.skip('test', pointless)
    return 'skipped'
  }
  return job.step('test', (say) => testNow(job, services, row, scan, say, path))
}

async function testNow(
  job: Job,
  services: Services,
  row: BackupRow,
  scan: ScanResult,
  say: (detail: string) => void,
  path?: string,
): Promise<'restorable' | 'skipped'> {
  const { backups, config, settings, toolbox } = services
  const result = await testRestore(toolbox, config.sandboxDir, {
    source: backups.source(row, settings.identities(), path),
    scan,
    partial: isPartial(row),
    serverVersion: row.server_version,
    encoding: row.encoding,
    databaseBytes: row.database_id ? (services.databases.find(row.database_id)?.size_bytes ?? null) : null,
    fileBytes: row.size_bytes,
    signal: job.signal,
    onProgress: (fraction) => job.progress(fraction),
    onLine: (line) => job.log(line),
  })
  for (const note of result.notes) job.log(note)

  if (result.outcome === 'skipped') {
    const message = `${intactMessage(scan)} It was not restored as a test: ${result.message}`
    // A test that could not be done says nothing against one that went well before.
    if (row.verification !== 'restorable') {
      backups.update(row.id, {
        verification: 'intact',
        verification_detail: JSON.stringify({
          message,
          tables: scan.tables,
          rows: scan.rows,
          notes: result.notes,
        }),
        verified_at: Date.now(),
      })
    }
    job.warn(`The test restore could not be done. ${result.message}`)
    return 'skipped'
  }
  const works = result.outcome === 'restorable'
  backups.update(row.id, {
    verification: works ? 'restorable' : 'failed',
    verification_detail: JSON.stringify({
      message: result.message,
      notes: result.notes,
      ...(result.outcome === 'restorable'
        ? { tables: result.tables, rows: result.rows, serverVersion: result.serverVersion }
        : {}),
    }),
    verified_at: Date.now(),
  })
  services.bus.emit({ type: 'changed', topics: ['backups', 'databases'] })
  if (result.outcome === 'failed') {
    const advice = result.needsMore && readContents(row)?.options
    throw new AppError(422, 'test-failed', `This backup cannot be restored completely. ${result.message}`, {
      hint: `${advice ? 'It needs something from another schema. Include that one too, or all of them. ' : ''}The file was kept so that you can look at it, but older backups were kept too. The log below shows every error.`,
    })
  }
  say(result.message)
  return 'restorable'
}

/** Stops before the disk is full, which would also stop other programs on the server. */
async function requireSpace(services: Services, databaseId: string, options: DumpOptions): Promise<void> {
  const disk = await services.backups.disk()
  if (!disk) return
  const last = services.backups.lastSize(databaseId, options) ?? 0
  const needed = Math.max(LEAST_FREE, last * 1.1)
  if (disk.free >= needed) return
  throw new AppError(
    507,
    'disk-full',
    last > LEAST_FREE
      ? `Only ${formatBytes(disk.free)} is free, and the last backup took ${formatBytes(last)}.`
      : `Only ${formatBytes(disk.free)} is free on the disk with the backups.`,
    { hint: 'Delete old backups, keep fewer of them, or use a larger disk.' },
  )
}

/** Returns the usual size when the new backup is less than half of it. */
export function suddenlySmaller(sizes: number[], size: number): number | null {
  if (sizes.length < 3) return null
  const usual = [...sizes].sort((a, b) => a - b)[Math.floor(sizes.length / 2)]!
  // Small databases vary a lot, and there is little to lose.
  return usual > 100_000 && size < usual / 2 ? usual : null
}

/** Makes sure that a new file name survives a power cut. */
async function syncFolder(dir: string): Promise<void> {
  const handle = await open(dir, 'r')
  try {
    await handle.sync()
  } catch {
    // Some network drives do not support this.
  } finally {
    await handle.close()
  }
}
