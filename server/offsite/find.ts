import { basename } from 'node:path'
import type { FoundOffsite } from '../../shared/types.ts'
import type { BackupRow } from '../data/backups.ts'
import { databaseOf, kindOf, type Manifest, readManifest } from '../data/find-files.ts'
import { retentionOf } from '../data/schedules.ts'
import { forgetLost } from '../jobs/clean-up.ts'
import { requireOffsite } from '../jobs/copy.ts'
import { AppError, errorMessage } from '../lib/errors.ts'
import { log } from '../lib/log.ts'
import type { Services } from '../services.ts'
import { type S3, UNAVAILABLE } from './s3.ts'

const AT_ONCE = 8

/**
 * Adds the backups in the bucket that this app does not know. After a server
 * was lost, a new installation finds its backups this way. One that cannot be
 * read is skipped, so that it never stands in the way of the others.
 */
export async function findOffsiteBackups(services: Services): Promise<FoundOffsite> {
  const storage = requireOffsite(services)
  const keys = new Set(await storage.list())
  const known = services.backups.knownOffsiteKeys()
  const unknown = [...keys].filter(
    (key) => kindOf(basename(key)) && !known.has(key) && keys.has(`${key}.json`),
  )
  const result: FoundOffsite = { found: 0, skipped: 0, example: null }
  for (let next = 0; next < unknown.length; next += AT_ONCE) {
    const group = unknown.slice(next, next + AT_ONCE)
    const described = await Promise.all(group.map((key) => describe(storage, key)))
    for (const [index, about] of described.entries()) {
      const key = group[index]!
      const outcome = typeof about === 'string' ? about : add(services, key, about, keys)
      if (outcome === 'added') result.found++
      else if (outcome !== 'known') {
        log.warn('skipped a backup in the off-site storage', { key, reason: outcome })
        result.skipped++
        result.example ??= { key, reason: outcome }
      }
    }
  }
  return result
}

/** The description of a backup in the bucket, or why there is none. */
async function describe(storage: S3, key: string): Promise<Manifest | string> {
  if (key.split('/').some((part) => part === '.' || part === '..')) {
    return 'A folder in its name is called “.” or “..”, and a web address cannot have that.'
  }
  try {
    return readManifest(await storage.getText(`${key}.json`)) ?? 'Its description is not one of this app.'
  } catch (error) {
    // The storage says no to this one file. When it does not work at all, there is no use in going on.
    if (error instanceof AppError && error.code !== UNAVAILABLE) return errorMessage(error)
    throw error
  }
}

/** Puts one backup in the list. Returns why, when it cannot. */
function add(services: Services, key: string, about: Manifest, keys: Set<string>): string {
  const { backups, databases } = services
  const same = backups.find(about.id)
  if (same) {
    // The list was made again from the files that are here, or the copy moved to another folder.
    const isMissed = !same.offsite_key || !keys.has(same.offsite_key)
    if (!isMissed || same.size_bytes !== about.sizeBytes || same.sha256 !== about.sha256) return 'known'
    backups.update(same.id, { offsite_key: key, offsite_at: Date.now() })
    return 'added'
  }
  // Without empty parts: "backups//shop.dump" would become a path outside the backup folder.
  const parts = key.split('/').filter(Boolean)
  // Two servers can use one bucket, each in its own folder, and have files with the same name.
  const path = [parts.slice(-2), parts].map((some) => some.join('/')).find((it) => !backups.isPathTaken(it))
  if (path === undefined) return 'Another backup in the list already has this name.'
  const kind = kindOf(basename(key))!
  const database = databaseOf(about.database, databases.list())
  backups.insert({
    id: about.id,
    database_id: database?.id ?? null,
    database_name: database?.name ?? about.database.name,
    schedule_id: null,
    schedule_name: about.schedule,
    run_id: null,
    origin: 'found',
    path,
    local: 0,
    format: kind.format,
    compression: about.compression,
    encrypted: kind.encrypted,
    size_bytes: about.sizeBytes,
    sha256: about.sha256,
    server_version: about.serverVersion,
    tool_version: about.toolVersion,
    encoding: about.encoding,
    contents: about.contents ? JSON.stringify(about.contents) : null,
    pinned: 0,
    note: null,
    verification: 'unverified',
    verification_detail: null,
    verified_at: null,
    offsite_key: key,
    offsite_at: Date.now(),
    created_at: Date.parse(about.createdAt),
  })
  return 'added'
}

/**
 * Notices off-site copies that are gone, for example because the storage
 * deletes old files by itself, so that the list never promises one of those.
 */
export async function noticeMissingCopies(services: Services, signal?: AbortSignal): Promise<void> {
  const { backups, bus, schedules } = services
  const storage = services.offsite()
  // Read before the bucket is, so that a copy that is made in the meantime does not count as gone.
  const known = backups.withOffsiteCopy()
  if (!storage || known.length === 0) return
  const keys = new Set(await storage.list(signal))
  const absent = known.filter((row) => !keys.has(row.offsite_key!))
  // When every copy is absent, this is probably another bucket, so the list stays as it is.
  if (absent.length === 0 || absent.length === known.length) return
  const gone: BackupRow[] = []
  for (const row of absent) {
    // The folder can have changed in the settings. Copies in the old one can still be used.
    if (await storage.exists(row.offsite_key!, signal)) continue
    if (backups.find(row.id)?.offsite_at !== row.offsite_at) continue
    backups.update(row.id, { offsite_key: null, offsite_at: null })
    log.info('the off-site copy of a backup is gone', { key: row.offsite_key! })
    gone.push(row)
  }
  for (const id of new Set(gone.map((row) => row.schedule_id))) {
    const schedule = id ? schedules.find(id) : undefined
    if (schedule) await forgetLost(services, schedule.id, retentionOf(schedule))
  }
  if (gone.length > 0) bus.emit({ type: 'changed', topics: ['backups', 'databases'] })
}
