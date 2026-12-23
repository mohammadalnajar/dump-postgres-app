import { DatabaseSync } from 'node:sqlite'
import { errorMessage } from './errors.ts'
import { log } from './log.ts'

const SQLITE_BUSY = 5

/**
 * Makes sure that only one app works in a data folder. A second one would
 * delete the unfinished backups of the first and start every schedule twice.
 *
 * SQLite locks the file through the system, so the lock also counts between
 * containers and disappears with the process, however that ends.
 * Returns null when another app has the lock.
 */
export function lockFolder(path: string): { release: () => void } | null {
  const file = new DatabaseSync(path, { timeout: 0 })
  try {
    file.exec('BEGIN EXCLUSIVE')
  } catch (error) {
    file.close()
    if ((error as { errcode?: number }).errcode === SQLITE_BUSY) return null
    // Some network disks have no locks. That is no reason to go without backups.
    log.warn('could not lock the data folder', { path, reason: errorMessage(error) })
    return { release: () => {} }
  }
  return { release: () => file.close() }
}
