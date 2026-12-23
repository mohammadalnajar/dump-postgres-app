import { DEFAULT_DUMP_OPTIONS, describeLimits, hasOnlyRows } from '../../../shared/options.ts'
import type { Backup, HealthState, Run, StepKey } from '../../../shared/types.ts'
import type { Toast } from './toast.ts'

/** The words for everything that the server names with a code. */

export type State = 'good' | 'warn' | 'bad' | 'live' | 'none'

export const HEALTH: Record<HealthState, { label: string; state: State }> = {
  protected: { label: 'Protected', state: 'good' },
  attention: { label: 'Needs attention', state: 'warn' },
  failing: { label: 'Failing', state: 'bad' },
  unprotected: { label: 'Not backed up', state: 'bad' },
}

export const isActive = (run: Pick<Run, 'status'>) => run.status === 'queued' || run.status === 'running'

export const RUN_STATUS: Record<Run['status'], { label: string; state: State }> = {
  queued: { label: 'Waiting', state: 'none' },
  running: { label: 'Running', state: 'live' },
  succeeded: { label: 'Done', state: 'good' },
  warning: { label: 'Done with a warning', state: 'warn' },
  failed: { label: 'Failed', state: 'bad' },
  cancelled: { label: 'Stopped', state: 'none' },
}

export const RUN_KIND: Record<Run['kind'], string> = {
  backup: 'Backup',
  verify: 'Check',
  restore: 'Restore',
  copy: 'Off-site copy',
}

/** "Backup of shop" */
export const runTitle = (run: Pick<Run, 'kind' | 'databaseName'>): string =>
  run.kind === 'restore' ? `Restore into ${run.databaseName}` : `${RUN_KIND[run.kind]} of ${run.databaseName}`

export function runTrigger(run: Run): string {
  const name = run.scheduleName ? `“${run.scheduleName}”` : 'a schedule'
  switch (run.trigger) {
    case 'schedule':
      return `Started by ${name}`
    case 'catch-up':
      return `Started late by ${name}, because the app was not running at the planned time`
    case 'retry':
      return `Started by ${name}, to try again`
    case 'before-restore':
      return 'Made before a restore'
    case 'manual':
      return `Started by ${run.actor ?? 'someone'}`
  }
}

export const STEPS: Record<StepKey, string> = {
  connect: 'Connect to the database',
  dump: 'Write the backup',
  check: 'Read it back',
  test: 'Restore it as a test',
  offsite: 'Copy it off-site',
  clean: 'Delete old backups',
  fetch: 'Download it from the off-site storage',
  safety: 'Back up the current contents',
  create: 'Create the new database',
  restore: 'Restore',
}

export function runOutcome(run: Run): Omit<Toast, 'id'> {
  const link = { to: `/activity/${run.id}`, label: 'Show' }
  const title = runTitle(run)
  if (run.status === 'failed')
    return { state: 'bad', text: `${title} failed. ${run.error?.message ?? ''}`, link }
  if (run.status === 'warning') return { state: 'warn', text: `${title} is done, with a warning.`, link }
  if (run.status === 'cancelled') return { state: 'warn', text: `${title} was stopped.`, link }
  return { state: 'good', text: `${title} is done.`, link }
}

export const VERIFICATION: Record<Backup['verification'], { label: string; state: State }> = {
  restorable: { label: 'Restore tested', state: 'good' },
  intact: { label: 'File is complete', state: 'good' },
  unverified: { label: 'Not checked yet', state: 'none' },
  failed: { label: 'Cannot be trusted', state: 'bad' },
}

/** Where the file is, or that it is gone. */
export function backupPlace(backup: Backup): { label: string; state: State } {
  if (backup.local) return { label: backup.offsiteAt ? 'Here and off-site' : 'On this server', state: 'none' }
  return backup.offsiteAt
    ? { label: 'Off-site only', state: 'none' }
    : { label: 'File is missing', state: 'bad' }
}

/** What is missing from it, in a few words, or null when everything is in it. */
export const backupLimits = ({ contents }: Backup, all?: boolean): string | null =>
  contents &&
  describeLimits(
    // A file from elsewhere only shows what is in it, not what somebody chose.
    contents.options ?? { ...DEFAULT_DUMP_OPTIONS, contents: hasOnlyRows(contents) ? 'data' : 'all' },
    all,
  )

export function backupFormat(backup: Backup): string {
  const format = { custom: 'PostgreSQL archive', plain: 'SQL file', tar: 'Tar archive' }[backup.format]
  const compressed = !['none', 'unknown'].includes(backup.compression)
  return `${format}${compressed ? `, compressed with ${backup.compression}` : ''}${backup.encrypted ? ', encrypted' : ''}`
}

export const AUDIT: Record<string, string> = {
  'account.created': 'Created the account',
  login: 'Signed in',
  'login.failed': 'Tried to sign in',
  logout: 'Signed out',
  'password.changed': 'Changed the password',
  'password.reset': 'Reset the password on the server',
  'two-factor.on': 'Switched on two-factor sign-in',
  'two-factor.off': 'Switched off two-factor sign-in',
  'recovery-codes.new': 'Made new recovery codes',
  'session.removed': 'Signed out a device',
  'database.created': 'Added a database',
  'database.changed': 'Changed a database',
  'database.deleted': 'Removed a database',
  'schedule.created': 'Added a schedule',
  'schedule.changed': 'Changed a schedule',
  'schedule.deleted': 'Deleted a schedule',
  'schedule.on': 'Switched on a schedule',
  'schedule.off': 'Switched off a schedule',
  'backup.started': 'Started a backup',
  'backup.downloaded': 'Downloaded a backup',
  'backup.deleted': 'Deleted a backup',
  'backup.kept': 'Marked a backup to keep',
  'backup.released': 'No longer keeps a backup',
  'restore.started': 'Started a restore',
  'run.cancelled': 'Stopped something that was running',
  'settings.changed': 'Changed the settings',
  'offsite.searched': 'Looked for backups in the off-site storage',
  'encryption.on': 'Switched on encryption',
  'encryption.off': 'Switched off encryption',
  'encryption.key-shown': 'Opened the recovery key',
  'encryption.key-added': 'Added a recovery key',
  'v1.import': 'Took over the data of version 1',
}
