import { cronProblem, nextRuns } from '../../shared/cron.ts'
import {
  type DumpOptions,
  dumpOptions,
  type RetentionPolicy,
  retentionPolicy,
  type ScheduleInput,
} from '../../shared/schemas.ts'
import type { Db } from '../db/index.ts'
import { AppError, notFound } from '../lib/errors.ts'
import { newId } from '../lib/ids.ts'

export interface ScheduleRow {
  id: string
  database_id: string
  database_name: string
  name: string
  cron: string
  timezone: string
  enabled: number
  options: string
  retention: string
  test_restore: number
  offsite: number
  heartbeat_url: string | null
  next_run_at: number | null
  attempt: number
  retry_at: number | null
  alert_level: number
  alerted_at: number | null
}

const SELECT = `
  SELECT schedules.*, databases.name AS database_name
  FROM schedules JOIN databases ON databases.id = schedules.database_id`

export class Schedules {
  readonly #db: Db

  constructor(db: Db) {
    this.#db = db
  }

  list(): ScheduleRow[] {
    return this.#db.all<ScheduleRow>(`${SELECT} ORDER BY databases.name COLLATE NOCASE, schedules.created_at`)
  }

  forDatabase(databaseId: string): ScheduleRow[] {
    return this.#db.all<ScheduleRow>(
      `${SELECT} WHERE database_id = ? ORDER BY schedules.created_at`,
      databaseId,
    )
  }

  find(id: string): ScheduleRow | undefined {
    return this.#db.get<ScheduleRow>(`${SELECT} WHERE schedules.id = ?`, id)
  }

  require(id: string): ScheduleRow {
    const row = this.find(id)
    if (!row) throw notFound('This schedule')
    return row
  }

  create(input: ScheduleInput, now = Date.now()): ScheduleRow {
    const id = newId('sch')
    this.#db.insert('schedules', { id, ...columns(input, now), created_at: now, updated_at: now })
    return this.require(id)
  }

  update(id: string, input: ScheduleInput, now = Date.now()): ScheduleRow {
    this.require(id)
    this.#db.update('schedules', id, { ...columns(input, now), attempt: 0, retry_at: null, updated_at: now })
    return this.require(id)
  }

  setEnabled(id: string, enabled: boolean, now = Date.now()): ScheduleRow {
    const row = this.require(id)
    this.#db.update('schedules', id, {
      enabled: enabled ? 1 : 0,
      next_run_at: enabled ? (nextRuns(row.cron, row.timezone, 1, new Date(now))[0] ?? null) : null,
      attempt: 0,
      retry_at: null,
      updated_at: now,
    })
    return this.require(id)
  }

  remove(id: string): void {
    this.#db.run('DELETE FROM schedules WHERE id = ?', id)
  }

  due(now: number): ScheduleRow[] {
    return this.#db.all<ScheduleRow>(
      `${SELECT} WHERE enabled = 1 AND (next_run_at <= ? OR retry_at <= ?) ORDER BY next_run_at`,
      now,
      now,
    )
  }

  /** Moves on to the next regular run after `now`. */
  advance(row: ScheduleRow, now: number): void {
    this.#db.update('schedules', row.id, {
      next_run_at: nextRuns(row.cron, row.timezone, 1, new Date(now))[0] ?? null,
    })
  }

  setRetry(id: string, attempt: number, retryAt: number | null): void {
    this.#db.update('schedules', id, { attempt, retry_at: retryAt })
  }

  setAlert(id: string, level: number, at: number | null): void {
    this.#db.update('schedules', id, { alert_level: level, alerted_at: at })
  }
}

function columns(input: ScheduleInput, now: number) {
  const problem = cronProblem(input.cron, input.timezone)
  if (problem) throw new AppError(422, 'bad-schedule', problem, { fields: { cron: problem } })
  return {
    database_id: input.databaseId,
    name: input.name,
    cron: input.cron.trim().replace(/\s+/g, ' '),
    timezone: input.timezone,
    enabled: input.enabled ? 1 : 0,
    options: JSON.stringify(input.options),
    retention: JSON.stringify(input.retention),
    test_restore: input.testRestore ? 1 : 0,
    offsite: input.offsite ? 1 : 0,
    heartbeat_url: input.heartbeatUrl,
    next_run_at: input.enabled ? (nextRuns(input.cron, input.timezone, 1, new Date(now))[0] ?? null) : null,
  }
}

export const optionsOf = (row: { options: string }): DumpOptions => dumpOptions.parse(JSON.parse(row.options))
export const retentionOf = (row: { retention: string }): RetentionPolicy =>
  retentionPolicy.parse(JSON.parse(row.retention))
