import type { RunStep } from '../../shared/types.ts'
import { type BackupRow, contentsOf } from '../data/backups.ts'
import { AppError } from '../lib/errors.ts'
import { checkArchive } from '../pg/archive.ts'
import type { ScanResult } from '../pg/sql-scanner.ts'
import { majorOf, type PgTools } from '../pg/tools.ts'
import type { Services } from '../services.ts'
import { intactMessage, test } from './backup.ts'
import { withLocalFile } from './copy.ts'
import type { Job } from './job.ts'

export interface VerifyInput {
  testRestore: boolean
}

export const verifySteps = (input: VerifyInput, row: BackupRow): RunStep[] => [
  ...(row.local === 1 ? [] : [{ key: 'fetch', status: 'pending' } as const]),
  { key: 'check', status: 'pending' },
  ...(input.testRestore ? [{ key: 'test', status: 'pending' } as const] : []),
]

export async function verify(job: Job, services: Services): Promise<string> {
  const input = JSON.parse(job.run.input) as VerifyInput
  const row = services.backups.require(job.run.backup_id ?? '')
  return withLocalFile(job, services, row, async (path) => {
    const scan = await job.step('check', (say) => checkFile(job, services, row, path, say))
    if (!input.testRestore) return 'The file is complete and undamaged.'
    await job.step('test', (say) => test(job, services, services.backups.require(row.id), scan, say, path))
    return services.backups.require(row.id).verification === 'restorable'
      ? 'The backup was restored completely into a temporary server.'
      : 'The file is complete and undamaged.'
  })
}

/** An archive is read by the version that fits it, SQL by the newest and safest psql. */
export const toolsFor = ({ toolbox }: Services, row: BackupRow): PgTools =>
  row.format === 'plain' ? toolbox.newest : toolbox.forArchive(majorOf(row.tool_version))

/** Reads a whole backup file and records the result. */
export async function checkFile(
  job: Job,
  services: Services,
  row: BackupRow,
  path: string,
  say: (detail: string) => void,
): Promise<ScanResult> {
  const { backups, settings } = services
  const source = backups.source(row, settings.identities(), path)
  try {
    const scan = await checkArchive(source, toolsFor(services, row), row.sha256, {
      signal: job.signal,
      onProgress: (fraction) => job.progress(fraction),
    })
    const message = scan.navicat
      ? 'This file was written by version 1 in its Navicat style, which could change data without an error. Do not count on it.'
      : intactMessage(scan)
    const options = row.contents ? JSON.parse(row.contents).options : undefined
    backups.update(row.id, {
      contents: contentsOf(scan, options),
      sha256: scan.sha256,
      verified_at: Date.now(),
      // Reading a file proves less than restoring it, so an earlier test result stays.
      ...(row.verification === 'restorable' && !scan.navicat
        ? {}
        : {
            verification: scan.navicat ? 'failed' : 'intact',
            verification_detail: JSON.stringify({ message, tables: scan.tables, rows: scan.rows }),
          }),
    })
    if (scan.navicat) job.warn(message)
    else say(message)
    return scan
  } catch (error) {
    // "No key" and "no tools" say nothing about the file itself.
    if (
      error instanceof AppError &&
      ['damaged', 'changed', 'incomplete', 'cannot-decrypt'].includes(error.code)
    ) {
      backups.update(row.id, {
        verification: 'failed',
        verification_detail: JSON.stringify({ message: error.message }),
        verified_at: Date.now(),
      })
    }
    throw error
  } finally {
    services.bus.emit({ type: 'changed', topics: ['backups', 'databases'] })
  }
}
