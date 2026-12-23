import { existsSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { formatBytes } from '../../shared/format.ts'
import type { RunStep } from '../../shared/types.ts'
import { type BackupRow, manifestPath } from '../data/backups.ts'
import { AppError } from '../lib/errors.ts'
import type { S3 } from '../offsite/s3.ts'
import type { Services } from '../services.ts'
import type { Job } from './job.ts'

export const copySteps = (): RunStep[] => [{ key: 'offsite', status: 'pending' }]

/** Copies one existing backup to the off-site storage. */
export async function copy(job: Job, services: Services): Promise<string> {
  const row = services.backups.require(job.run.backup_id ?? '')
  return job.step('offsite', async (say) => {
    const text = await copyOffsite(services, row, job.signal, (fraction) => job.progress(fraction))
    say(text)
    return text
  })
}

export function requireOffsite(services: Services): S3 {
  const storage = services.offsite()
  if (!storage) {
    throw new AppError(409, 'offsite-off', 'Off-site storage is not switched on.', {
      hint: 'Set it up under Settings, Off-site copies.',
    })
  }
  return storage
}

export async function copyOffsite(
  services: Services,
  row: BackupRow,
  signal: AbortSignal,
  onProgress: (fraction: number) => void,
): Promise<string> {
  const storage = requireOffsite(services)
  const key = storage.key(row.path)
  const { backups, databases } = services
  const file = backups.file(row)
  // Files from version 1, or that somebody put in the folder, do not have a description yet.
  if (!existsSync(manifestPath(file))) {
    await backups.writeManifest(row, row.database_id ? databases.find(row.database_id) : undefined)
  }
  await storage.putFile(key, file, { signal, onProgress })
  // The description goes along, so that the bucket alone is enough to find everything again.
  await storage.putFile(`${key}.json`, manifestPath(file), { signal })
  backups.update(row.id, { offsite_key: key, offsite_at: Date.now() })
  services.bus.emit({ type: 'changed', topics: ['backups'] })
  return `Copied ${formatBytes(row.size_bytes)} to the off-site storage.`
}

/**
 * Gives the job a local file to work with. A backup that only exists off-site
 * is downloaded first and removed again afterwards.
 */
export async function withLocalFile<T>(
  job: Job,
  services: Services,
  row: BackupRow,
  work: (path: string) => Promise<T>,
): Promise<T> {
  if (row.local === 1) return work(services.backups.file(row))
  const key = row.offsite_key
  if (!key) throw new AppError(410, 'file-gone', 'The file of this backup no longer exists.')
  const path = join(services.backups.dir, `.fetched-${row.id}-${job.run.id}`)
  try {
    await job.step('fetch', async (say) => {
      const disk = await services.backups.disk()
      if (disk && disk.free < row.size_bytes + 50_000_000) {
        throw new AppError(
          507,
          'disk-full',
          `The download needs ${formatBytes(row.size_bytes)}, but only ${formatBytes(disk.free)} is free.`,
        )
      }
      const got = await requireOffsite(services).getFile(key, path, {
        signal: job.signal,
        onProgress: (fraction) => job.progress(fraction),
      })
      say(`Downloaded ${formatBytes(got.sizeBytes)} from the off-site storage.`)
    })
    return await work(path)
  } finally {
    await rm(path, { force: true })
  }
}
