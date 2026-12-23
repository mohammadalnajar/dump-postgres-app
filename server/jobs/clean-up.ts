import { basename } from 'node:path'
import { selectExpired } from '../../shared/retention.ts'
import type { RetentionPolicy } from '../../shared/schemas.ts'
import type { BackupRow } from '../data/backups.ts'
import { AppError, errorMessage } from '../lib/errors.ts'
import { log } from '../lib/log.ts'
import type { Services } from '../services.ts'

export interface CleanUpResult {
  deleted: number
  bytes: number
  problems: string[]
}

/**
 * Deletes the backups of one schedule that its rules no longer keep.
 *
 * Only backups of this very schedule are ever considered. Backups that failed
 * their test are judged on their own, so they can never push out a good one.
 */
export async function cleanUp(
  services: Services,
  scheduleId: string,
  policy: RetentionPolicy,
  now = Date.now(),
): Promise<CleanUpResult> {
  const { backups, settings } = services
  const offsite = settings.get('offsite')
  // While the storage is switched off its copies stay. They go once it is on again.
  const mirror = offsite.enabled && offsite.mirrorDeletes
  // A copy that only exists off-site is left alone, unless those have to go as well. That also
  // catches up on copies that could not be deleted earlier because the storage did not answer.
  const all = backups.forSchedule(scheduleId).filter((row) => row.local === 1 || (mirror && row.offsite_key))
  const busy = busyBackups(services)
  const expired = expiredOf(services, all, policy, now)

  const result: CleanUpResult = { deleted: 0, bytes: 0, problems: [] }
  for (const row of all) {
    if (!expired.has(row.id) || busy.has(row.id)) continue
    try {
      await deleteBackup(services, row, { offsite: mirror })
      result.deleted++
      result.bytes += row.size_bytes
    } catch (error) {
      result.problems.push(`${basename(row.path)} could not be deleted. ${errorMessage(error)}`)
    }
  }
  await forgetLost(services, scheduleId, policy, now)
  if (result.deleted > 0) services.bus.emit({ type: 'changed', topics: ['backups', 'databases'] })
  return result
}

/**
 * Removes backups from the list that have no file left, here or off-site. They
 * are shown as missing until the rules would have deleted them anyway. In the
 * clean-up itself they do not count, because they would push out a real one.
 */
export async function forgetLost(
  services: Services,
  scheduleId: string,
  policy: RetentionPolicy,
  now = Date.now(),
): Promise<void> {
  const listed = services.backups.forSchedule(scheduleId)
  const expired = expiredOf(services, listed, policy, now)
  for (const row of listed) {
    if (row.local === 1 || row.offsite_key || !expired.has(row.id)) continue
    await deleteBackup(services, row, { offsite: false })
  }
}

function expiredOf(
  { config }: Services,
  rows: BackupRow[],
  policy: RetentionPolicy,
  now: number,
): Set<string> {
  const isFailed = (row: BackupRow) => row.verification === 'failed'
  return new Set(
    [rows.filter(isFailed), rows.filter((row) => !isFailed(row))].flatMap((group) => {
      const items = group.map((row) => ({
        id: row.id,
        createdAt: row.created_at,
        pinned: row.pinned === 1,
      }))
      return selectExpired(items, policy, config.timezone, now)
    }),
  )
}

/** Backups that are being restored, tested or copied right now. */
export function busyBackups(services: Services): Set<string> {
  return new Set(
    services.runs
      .active()
      .filter((run) => run.kind !== 'backup' && run.backup_id)
      .map((run) => run.backup_id!),
  )
}

/**
 * Deletes a backup. Its record only disappears when no copy is left, so an
 * off-site copy that is kept, or that cannot be deleted now, stays in the list.
 */
export async function deleteBackup(
  services: Services,
  row: BackupRow,
  what: { offsite: boolean },
): Promise<void> {
  const { backups, db } = services
  if (row.local === 1) {
    await backups.deleteFile(row)
    backups.update(row.id, { local: 0 })
  }
  if (row.offsite_key && !what.offsite) return
  if (row.offsite_key) {
    const storage = services.offsite()
    if (!storage) {
      throw new AppError(
        409,
        'offsite-off',
        'Its off-site copy was kept, because off-site storage is switched off.',
      )
    }
    await storage.remove(row.offsite_key)
    await storage.remove(`${row.offsite_key}.json`)
  }
  db.run('DELETE FROM backups WHERE id = ?', row.id)
  log.info('deleted a backup', { path: row.path })
}
