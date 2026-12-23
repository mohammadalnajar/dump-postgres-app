import {
  closeSync,
  type Dirent,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
} from 'node:fs'
import { basename, join } from 'node:path'
import { z } from 'zod'
import { newId } from '../lib/ids.ts'
import { log } from '../lib/log.ts'
import { type BackupRow, type Backups, manifestPath } from './backups.ts'
import type { DatabaseRow } from './databases.ts'

const DEEPEST = 3
const OTHER_SIZE = 'The file has another size than when it was written.'

/** What the backup folder says about its own files, for backups that are not in the list yet. */
const manifest = z.object({
  id: z.string().regex(/^bak_[a-z0-9]{14}$/),
  createdAt: z.iso.datetime(),
  database: z.object({ name: z.string().max(80), host: z.string(), port: z.number(), dbname: z.string() }),
  schedule: z.string().nullable(),
  compression: z.string().max(20),
  sizeBytes: z.number(),
  sha256: z.string().nullable(),
  serverVersion: z.string().nullable(),
  toolVersion: z.string().nullable(),
  encoding: z.string().nullable(),
  contents: z.record(z.string(), z.unknown()).nullable(),
})
export type Manifest = z.infer<typeof manifest>

export const readManifest = (text: string): Manifest | null => {
  try {
    return manifest.safeParse(JSON.parse(text)).data ?? null
  } catch {
    return null
  }
}

/** The database that a backup was made of. Two can have the same address, and then the name decides. */
export function databaseOf(
  { host, port, dbname, name }: Manifest['database'],
  databases: DatabaseRow[],
): DatabaseRow | undefined {
  const same = databases.filter((db) => db.host === host && db.port === port && db.dbname === dbname)
  return same.find((db) => db.name === name) ?? same[0]
}

/** Format, compression and encryption, judged by the file name. */
export function kindOf(filename: string): Pick<BackupRow, 'format' | 'compression' | 'encrypted'> | null {
  const encrypted = filename.endsWith('.age') ? 1 : 0
  const name = encrypted ? filename.slice(0, -4) : filename
  if (/\.(dump|backup|custom)$/i.test(name)) return { format: 'custom', compression: 'unknown', encrypted }
  if (/\.sql\.gz$/i.test(name)) return { format: 'plain', compression: 'gzip', encrypted }
  if (/\.sql$/i.test(name)) return { format: 'plain', compression: 'none', encrypted }
  if (/\.tar$/i.test(name)) return { format: 'tar', compression: 'none', encrypted }
  return null
}

/** Version 1 wrote "shop_20261223_030000.sql" and "shop_nightly_20261223_030000.sql", in local time. */
export function legacyStamp(filename: string): { prefix: string; at: number } | null {
  const found = /^(.+)_(\d{4})(\d\d)(\d\d)_(\d\d)(\d\d)(\d\d)\.\w+$/.exec(filename)
  if (!found) return null
  const [year, month, day, hour, minute, second] = found.slice(2)
  // Without a zone this is local time, which is what version 1 wrote.
  const at = Date.parse(`${year}-${month}-${day}T${hour}:${minute}:${second}`)
  return Number.isNaN(at) ? null : { prefix: found[1]!, at }
}

export type Owner = Partial<
  Pick<BackupRow, 'database_id' | 'database_name' | 'schedule_id' | 'schedule_name' | 'origin'>
>

/**
 * Adds backup files that the list does not know yet: files from version 1,
 * files someone copied here, or everything after the app's database was lost.
 */
export function findNewFiles(
  backups: Backups,
  databases: DatabaseRow[],
  ownerOf: (filename: string, stamp: ReturnType<typeof legacyStamp>) => Owner | null = () => null,
): BackupRow[] {
  const known = backups.knownPaths()
  const added: BackupRow[] = []
  for (const path of listFiles(backups.dir)) {
    const relative = backups.relative(path)
    const name = basename(path)
    if (known.has(relative) || name.startsWith('.')) continue
    const kind = kindOf(name)
    if (!kind) continue
    try {
      const row = describe(path, relative, kind, databases, ownerOf)
      // The same manifest next to a copy of the file must not take over the original's record.
      if (backups.find(row.id)) row.id = newId('bak')
      backups.insert(row)
      added.push(row)
    } catch (error) {
      log.warn('could not read a file in the backup folder', { path, reason: (error as Error).message })
    }
  }
  if (added.length > 0) log.info('found backups that were not in the list', { count: added.length })
  return added
}

function describe(
  path: string,
  relative: string,
  kind: Pick<BackupRow, 'format' | 'compression' | 'encrypted'>,
  databases: DatabaseRow[],
  ownerOf: (filename: string, stamp: ReturnType<typeof legacyStamp>) => Owner | null,
): BackupRow {
  const name = basename(path)
  const { size, mtimeMs } = statSync(path)
  const stamp = legacyStamp(name)
  const about = existsSync(manifestPath(path)) ? readManifest(readFileSync(manifestPath(path), 'utf8')) : null
  const problem =
    size === 0
      ? 'The file is empty. Version 1 left files like this behind when a backup failed.'
      : about && about.sizeBytes !== size
        ? OTHER_SIZE
        : kind.format === 'plain' && kind.compression === 'none' && !kind.encrypted && isNavicat(path)
          ? 'This file was written by version 1 in its Navicat style, which could change data without an error. Do not count on it.'
          : null
  const row: BackupRow = {
    id: about?.id ?? newId('bak'),
    database_id: null,
    database_name: about?.database.name ?? stamp?.prefix ?? 'unknown',
    schedule_id: null,
    schedule_name: about?.schedule ?? null,
    run_id: null,
    origin: 'found',
    path: relative,
    local: 1,
    ...kind,
    size_bytes: size,
    sha256: about?.sha256 ?? null,
    server_version: about?.serverVersion ?? null,
    tool_version: about?.toolVersion ?? null,
    encoding: about?.encoding ?? null,
    contents: about?.contents ? JSON.stringify(about.contents) : null,
    pinned: 0,
    note: null,
    verification: problem ? 'failed' : 'unverified',
    verification_detail: problem ? JSON.stringify({ message: problem }) : null,
    verified_at: problem ? Date.now() : null,
    offsite_key: null,
    offsite_at: null,
    created_at: about ? Date.parse(about.createdAt) : Math.round(stamp?.at ?? mtimeMs),
  }
  if (about) {
    row.compression = about.compression
    const database = databaseOf(about.database, databases)
    if (database) Object.assign(row, { database_id: database.id, database_name: database.name })
  }
  return { ...row, ...(about ? {} : ownerOf(name, stamp)) }
}

/** Removes files of runs that were cut off. Only called while nothing is running. */
export function removeUnfinishedFiles(dir: string): void {
  for (const path of listFiles(dir)) {
    const name = basename(path)
    if (!(name.endsWith('.partial') && kindOf(name.slice(0, -8))) && !name.startsWith('.fetched-bak_'))
      continue
    try {
      rmSync(path, { force: true })
      log.info('removed an unfinished file', { path })
    } catch (error) {
      log.warn('could not remove an unfinished file', { path, reason: (error as Error).message })
    }
  }
}

/**
 * Notices backups whose file has disappeared. When every file is gone at once,
 * the folder is probably not mounted, so the list stays as it is.
 */
export function noticeMissingFiles(backups: Backups): { missing: number; folderEmpty: boolean } {
  for (const row of backups.withoutLocalFile()) noticeReturnedFile(backups, row)
  const local = backups.withLocalFile()
  const missing = local.filter((row) => !existsSync(backups.file(row)))
  if (missing.length > 0 && missing.length === local.length)
    return { missing: missing.length, folderEmpty: true }
  for (const row of missing) {
    backups.update(row.id, { local: 0 })
    log.warn('the file of a backup has disappeared', { path: row.path })
  }
  return { missing: missing.length, folderEmpty: false }
}

/** A file that was missing can be put back, or its disk is connected again. Returns the current record. */
export function noticeReturnedFile(backups: Backups, row: BackupRow): BackupRow {
  const size = row.local === 1 ? null : sizeOf(backups, row)
  if (size === null) return row
  const isOther = size !== row.size_bytes
  backups.update(row.id, {
    local: 1,
    ...(isOther
      ? { verification: 'failed', verification_detail: JSON.stringify({ message: OTHER_SIZE }) }
      : {}),
  })
  log.info('the file of a backup is back', { path: row.path })
  return backups.require(row.id)
}

/** Null when there is no file, or when it is in a folder that this app may not read. */
function sizeOf(backups: Backups, row: BackupRow): number | null {
  try {
    const about = statSync(backups.file(row))
    return about.isFile() ? about.size : null
  } catch {
    return null
  }
}

function listFiles(dir: string, depth = 1): string[] {
  const files: string[] = []
  let entries: Dirent[]
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch (error) {
    if (depth === 1) throw error
    // A disk of its own has "lost+found", which only root may read.
    log.info('skipped a folder that cannot be read', { path: dir, reason: (error as Error).message })
    return files
  }
  for (const entry of entries) {
    const path = join(dir, entry.name)
    // Links are not followed: they could point out of the backup folder.
    if (entry.isFile()) files.push(path)
    else if (entry.isDirectory() && depth < DEEPEST) files.push(...listFiles(path, depth + 1))
  }
  return files
}

function isNavicat(path: string): boolean {
  const file = openSync(path, 'r')
  try {
    const start = Buffer.alloc(1024)
    const length = readSync(file, start, 0, start.length, 0)
    return start.toString('latin1', 0, length).includes('Navicat Premium Data Transfer')
  } finally {
    closeSync(file)
  }
}
