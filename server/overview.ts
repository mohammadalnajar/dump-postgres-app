import { existsSync } from 'node:fs'
import { dayKey, formatBytes, plural } from '../shared/format.ts'
import { hasAllOf, hasOnlyRows } from '../shared/options.ts'
import type { Database, Day, Health, Overview, Run, Schedule } from '../shared/types.ts'
import { type BackupRow, readContents, toBackup } from './data/backups.ts'
import type { DatabaseRow } from './data/databases.ts'
import { type PastRun, toRun } from './data/runs.ts'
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

/** The backup runs of the last 30 days, for each database. */
const pastRuns = (services: Services, now: number): Map<string, PastRun[]> =>
  Map.groupBy(services.runs.backupRunsSince(now - (DAYS + 1) * DAY), (run) => run.database_id ?? '')

/** The 30-day strip of one database. The runs have to be in the order in which they started. */
export function toDays(runs: PastRun[], timezone: string, now: number): Day[] {
  const byDay = Map.groupBy(runs, (run) => dayKey(run.created_at, timezone))
  const days: Day[] = []
  // Noon keeps every step inside the right calendar day, also when the clocks change.
  const noon = Date.parse(`${dayKey(now, timezone)}T12:00:00Z`)
  for (let back = DAYS - 1; back >= 0; back--) {
    const date = new Date(noon - back * DAY).toISOString().slice(0, 10)
    const ofDay = byDay.get(date) ?? []
    const count = (status: Run['status']) => ofDay.filter((run) => run.status === status).length
    const warned = count('warning')
    const good = count('succeeded') + warned
    const state =
      ofDay.length === 0
        ? 'none'
        : good === 0
          ? 'failed'
          : warned > 0 || hasOpenFailure(ofDay)
            ? 'warning'
            : 'good'
    days.push({ date, state, good, warned, failed: count('failed') })
  }
  return days
}

/** Whether a schedule failed, and neither another try nor a backup by hand made up for it. */
function hasOpenFailure(runs: PastRun[]): boolean {
  const failed = new Set<string>()
  for (const { schedule_id, status } of runs) {
    if (status === 'failed') {
      if (schedule_id) failed.add(schedule_id)
    } else if (schedule_id) failed.delete(schedule_id)
    else failed.clear()
  }
  return failed.size > 0
}

export function toDatabase(
  services: Services,
  row: DatabaseRow,
  timezone: string,
  past?: Map<string, PastRun[]>,
  now = Date.now(),
): Database {
  const { backups, runs, schedules } = services
  const plans = schedules.forDatabase(row.id)
  const active = plans.filter((plan) => plan.enabled === 1)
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
    health: healthOf(
      active,
      { backup: last, run: lastRun ? toRun(lastRun) : null },
      active.map((plan) => trackOf(services, plan, active.length > 1)),
      now,
    ),
    days: toDays((past ?? pastRuns(services, now)).get(row.id) ?? [], timezone, now),
    scheduleCount: active.length,
    nextRunAt: next.length > 0 ? Math.min(...next) : null,
    lastBackup: last ? toBackup(last) : null,
    backupCount: totals.count,
    backupBytes: totals.bytes,
  }
}

/** How one line of backups is doing: that of a schedule, or all of them together. */
export interface Track {
  /** The schedule, when there is more than one. */
  name?: string
  /** The newest backup. */
  backup: BackupRow | undefined
  /** How the last run ended. */
  run: Run | null
  /** Another schedule made a newer backup that has everything this one should have had. */
  covered?: boolean
}

/**
 * How a schedule is doing. Somebody who makes the same backup by hand makes up
 * for a failure. When another schedule does so by chance, the data is safe, but
 * somebody still has to look at the one that failed.
 */
function trackOf({ backups, runs }: Services, plan: ScheduleRow, named: boolean): Track {
  const name = named ? plan.name : undefined
  const backup = backups.newestOfSchedule(plan.id)
  const run = runs.lastBackupRun('schedule_id', plan.id)
  const since = Math.max(backup?.created_at ?? 0, run?.created_at ?? 0)
  const wanted = optionsOf(plan)
  const newer = backups.madeAfter(plan.database_id, since).filter((row) => {
    const options = readContents(row)?.options
    return options && row.verification !== 'failed' && hasAllOf(options, wanted)
  })
  const byHand = newer.find((row) => row.schedule_id === null)
  if (byHand) {
    const made = byHand.run_id ? runs.find(byHand.run_id) : undefined
    return { name, backup: byHand, run: made ? toRun(made) : null }
  }
  return { name, backup, run: run ? toRun(run) : null, covered: newer.length > 0 }
}

/** One word and one sentence: is this database safe, and if not, why? */
export function healthOf(
  schedules: Pick<ScheduleRow, 'name' | 'enabled' | 'next_run_at'>[],
  newest: Track,
  ofSchedules: Track[],
  now: number,
): Health {
  const active = schedules.filter((schedule) => schedule.enabled === 1)
  const tracks = [...ofSchedules, newest]
  const problems = tracks.flatMap((track) => problemOf(track) ?? [])
  const failing = problems.find(({ state }) => state === 'failing')
  if (failing) return failing
  if (!newest.backup) {
    if (active.length === 0) {
      return { state: 'unprotected', reason: 'There is no backup of this database, and none is planned.' }
    }
    return {
      state: 'attention',
      reason: newest.run
        ? 'There is no backup left. The next one is planned.'
        : 'The first backup has not run yet.',
    }
  }
  const overdue = active.find(
    (schedule) => schedule.next_run_at !== null && now - schedule.next_run_at > HOUR,
  )
  if (overdue) return { state: 'failing', reason: `The backup “${overdue.name}” should have started by now.` }
  if (active.length === 0) {
    return { state: 'attention', reason: 'No schedule is switched on, so no new backups are made.' }
  }
  if (problems[0]) return problems[0]
  const missing = whatIsMissing(tracks)
  if (missing) return { state: 'attention', reason: missing }
  return {
    state: 'protected',
    reason:
      newest.backup.verification === 'restorable'
        ? 'The newest backup was restored as a test, and it works.'
        : 'The newest backup was read back and is complete.',
  }
}

function problemOf({ name, backup, run, covered }: Track): Health | null {
  const of = name ? ` of “${name}”` : ''
  const bad = (reason: string): Health => ({ state: covered ? 'attention' : 'failing', reason })
  const doubtful = (reason: string): Health => ({ state: 'attention', reason })
  if (run?.status === 'failed') return bad(`The last backup${of} failed. ${run.error?.message ?? ''}`.trim())
  if (backup && backup.local === 0 && !backup.offsite_key) {
    return bad(`The file of the newest backup${of} has disappeared.`)
  }
  if (backup?.verification === 'failed') {
    return bad(`The newest backup${of} is damaged or cannot be restored.`)
  }
  if (run?.status === 'warning') {
    return doubtful(run.summary ?? `The last backup${of} finished with a warning.`)
  }
  if (backup?.verification === 'unverified') {
    return doubtful(`The newest backup${of} has not been checked yet.`)
  }
  return null
}

/** Backups of one part can be exactly what somebody asked for, and still not bring a database back. */
function whatIsMissing(tracks: Track[]): string | null {
  const parts = new Set(
    tracks.flatMap(({ backup }) => {
      if (!backup) return []
      const contents = readContents(backup)
      return hasOnlyRows(contents) ? 'data' : (contents?.options?.contents ?? 'all')
    }),
  )
  if (parts.has('all') || parts.size === 2) return null
  return parts.has('schema')
    ? 'The backups have only the structure and no rows, so the data itself is not safe.'
    : 'The backups have only rows. Without the tables they cannot bring this database back.'
}

export function listDatabases(services: Services, timezone: string, now = Date.now()): Database[] {
  const past = pastRuns(services, now)
  return services.databases.list().map((row) => toDatabase(services, row, timezone, past, now))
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
