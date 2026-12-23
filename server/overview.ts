import { existsSync } from 'node:fs'
import { dayKey, formatBytes, plural } from '../shared/format.ts'
import type { Database, Day, Health, Overview, Run, Schedule } from '../shared/types.ts'
import { type BackupRow, toBackup } from './data/backups.ts'
import type { DatabaseRow } from './data/databases.ts'
import { toRun } from './data/runs.ts'
import { optionsOf, retentionOf, type ScheduleRow } from './data/schedules.ts'
import { unreadImport } from './legacy/import.ts'
import type { Services } from './services.ts'

const DAYS = 30
const DAY = 86_400_000
const HOUR = 3_600_000

export function toSchedule(services: Services, row: ScheduleRow): Schedule {
  const last = services.runs.lastBackupRun('schedule_id', row.id)
  return {
    id: row.id,
    databaseId: row.database_id,
    databaseName: row.database_name,
    name: row.name,
    cron: row.cron,
    timezone: row.timezone,
    enabled: row.enabled === 1,
    options: optionsOf(row),
    retention: retentionOf(row),
    testRestore: row.test_restore === 1,
    offsite: row.offsite === 1,
    heartbeatUrl: row.heartbeat_url,
    nextRunAt: row.next_run_at,
    retryAt: row.retry_at,
    lastRun: last ? toRun(last) : null,
  }
}

type DayCounts = Map<string, Map<string, { good: number; warning: number; failed: number }>>

/** Backup runs per database and calendar day, for the 30-day strips. */
function countDays(services: Services, timezone: string, now: number): DayCounts {
  const counts: DayCounts = new Map()
  for (const run of services.runs.backupRunsSince(now - (DAYS + 1) * DAY)) {
    if (!run.database_id) continue
    const days = counts.get(run.database_id) ?? new Map()
    counts.set(run.database_id, days)
    const key = dayKey(run.created_at, timezone)
    const day = days.get(key) ?? { good: 0, warning: 0, failed: 0 }
    days.set(key, day)
    if (run.status === 'succeeded') day.good++
    else if (run.status === 'warning') day.warning++
    else day.failed++
  }
  return counts
}

function toDays(counts: DayCounts, databaseId: string, timezone: string, now: number): Day[] {
  const days: Day[] = []
  // Noon keeps every step inside the right calendar day, also when the clocks change.
  const noon = Date.parse(`${dayKey(now, timezone)}T12:00:00Z`)
  for (let back = DAYS - 1; back >= 0; back--) {
    const date = new Date(noon - back * DAY).toISOString().slice(0, 10)
    const day = counts.get(databaseId)?.get(date)
    const good = (day?.good ?? 0) + (day?.warning ?? 0)
    // A day with a failure that was made good by a retry counts as good.
    const state = !day ? 'none' : good === 0 ? 'failed' : day.warning > 0 ? 'warning' : 'good'
    days.push({ date, state, good, failed: day?.failed ?? 0 })
  }
  return days
}

export function toDatabase(
  services: Services,
  row: DatabaseRow,
  timezone: string,
  counts?: DayCounts,
  now = Date.now(),
): Database {
  const { backups, runs, schedules } = services
  const plans = schedules.forDatabase(row.id)
  const last = backups.newest(row.id)
  const totals = backups.totals(row.id)
  const lastRun = runs.lastBackupRun('database_id', row.id)
  const next = plans.map((plan) => plan.next_run_at).filter((at) => at !== null)
  return {
    id: row.id,
    name: row.name,
    host: row.host,
    port: row.port,
    dbname: row.dbname,
    username: row.username,
    hasPassword: row.password !== null,
    sslMode: row.ssl_mode,
    hasRootCert: row.ssl_root_cert !== null,
    serverVersion: row.server_version,
    sizeBytes: row.size_bytes,
    health: healthOf(plans, last, lastRun ? toRun(lastRun) : null, now),
    days: toDays(counts ?? countDays(services, timezone, now), row.id, timezone, now),
    scheduleCount: plans.filter((plan) => plan.enabled === 1).length,
    nextRunAt: next.length > 0 ? Math.min(...next) : null,
    lastBackup: last ? toBackup(last) : null,
    backupCount: totals.count,
    backupBytes: totals.bytes,
  }
}

/** One word and one sentence: is this database safe, and if not, why? */
export function healthOf(
  schedules: ScheduleRow[],
  last: BackupRow | undefined,
  lastRun: Run | null,
  now: number,
): Health {
  const active = schedules.filter((schedule) => schedule.enabled === 1)
  if (!last) {
    if (lastRun?.status === 'failed') return failing(lastRun)
    return active.length > 0
      ? { state: 'attention', reason: 'The first backup has not run yet.' }
      : { state: 'unprotected', reason: 'There is no backup of this database, and none is planned.' }
  }
  if (lastRun?.status === 'failed') return failing(lastRun)
  if (last.local === 0 && !last.offsite_key) {
    return { state: 'failing', reason: 'The file of the newest backup has disappeared.' }
  }
  if (last.verification === 'failed') {
    return { state: 'failing', reason: 'The newest backup is damaged or cannot be restored.' }
  }
  const overdue = active.find(
    (schedule) => schedule.next_run_at !== null && now - schedule.next_run_at > HOUR,
  )
  if (overdue) return { state: 'failing', reason: `The backup “${overdue.name}” should have started by now.` }
  if (active.length === 0) {
    return { state: 'attention', reason: 'No schedule is switched on, so no new backups are made.' }
  }
  if (lastRun?.status === 'warning') {
    return { state: 'attention', reason: lastRun.summary ?? 'The last backup finished with a warning.' }
  }
  if (last.verification === 'restorable') {
    return { state: 'protected', reason: 'The newest backup was restored as a test, and it works.' }
  }
  return last.verification === 'intact'
    ? { state: 'protected', reason: 'The newest backup was read back and is complete.' }
    : { state: 'attention', reason: 'The newest backup has not been checked yet.' }
}

const failing = (run: Run): Health => ({
  state: 'failing',
  reason: `The last backup failed. ${run.error?.message ?? ''}`.trim(),
})

export function listDatabases(services: Services, timezone: string, now = Date.now()): Database[] {
  const counts = countDays(services, timezone, now)
  return services.databases.list().map((row) => toDatabase(services, row, timezone, counts, now))
}

export async function buildOverview(
  services: Services,
  { timezone, twoFactor }: { timezone: string; twoFactor: boolean },
): Promise<Overview> {
  const { backups, runs, settings } = services
  const totals = backups.totals()
  const notifications = settings.get('notifications')
  const encryption = settings.get('encryption')
  const disk = await backups.disk()
  return {
    databases: listDatabases(services, timezone),
    active: runs.active().map(toRun),
    recent: runs.list({ limit: 6 }).items,
    backupCount: totals.count,
    backupBytes: totals.bytes,
    disk,
    setUp: {
      twoFactor,
      notifications: notifications.email.enabled || notifications.webhook.enabled,
      offsite: settings.get('offsite').enabled,
      encryption: encryption.enabled,
      testRestore: services.schedules
        .list()
        .some((schedule) => schedule.enabled === 1 && schedule.test_restore === 1),
    },
    problems: findProblems(services, disk),
    imported: unreadImport(services),
  }
}

/** Problems of the app itself, which would make backups fail or get lost. */
function findProblems(services: Services, disk: { free: number; total: number } | null): string[] {
  const { backups, notifier, settings, toolbox } = services
  const problems: string[] = []
  if (toolbox.all.length === 0) {
    problems.push('The PostgreSQL client tools are not installed on this server, so no backup can be made.')
  }
  const local = backups.withLocalFile()
  if (local.length > 0 && local.every((row) => !existsSync(backups.file(row)))) {
    problems.push(
      `The backup folder is empty, but it should have ${plural(local.length, 'file')}. Check that the right folder or volume is connected.`,
    )
  }
  if (disk && disk.free < Math.min(disk.total * 0.05, 5_000_000_000)) {
    problems.push(`The disk with the backups is almost full: ${formatBytes(disk.free)} is free.`)
  }
  const { enabled, keySaved } = settings.get('encryption')
  if (enabled && !keySaved) {
    problems.push(
      'New backups are encrypted, but you have not saved the recovery key yet. Without it they are lost if this server breaks.',
    )
  }
  const notProblem = notifier.problem
  if (notProblem) problems.push(`The last notification could not be sent. ${notProblem}`)
  return problems
}
