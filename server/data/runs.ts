import type {
  Page,
  Run,
  RunDetail,
  RunError,
  RunKind,
  RunStatus,
  RunStep,
  RunTrigger,
} from '../../shared/types.ts'
import type { Db } from '../db/index.ts'
import { parseCursor, toPage } from '../db/page.ts'
import { notFound } from '../lib/errors.ts'
import { newId } from '../lib/ids.ts'

const KEEP_RUNS = 5000

export interface RunRow {
  id: string
  kind: RunKind
  status: RunStatus
  trigger: RunTrigger
  actor: string | null
  database_id: string | null
  database_name: string
  schedule_id: string | null
  schedule_name: string | null
  backup_id: string | null
  input: string
  steps: string
  progress: number | null
  summary: string | null
  error: string | null
  log: string
  created_at: number
  started_at: number | null
  finished_at: number | null
}

export interface NewRun {
  kind: RunKind
  trigger: RunTrigger
  actor: string | null
  databaseId: string | null
  databaseName: string
  scheduleId?: string | null
  scheduleName?: string | null
  backupId?: string | null
  input: unknown
  steps: RunStep[]
}

export interface RunFilter {
  databaseId?: string
  scheduleId?: string
  kind?: RunKind
  status?: 'problem'
  before?: string
  limit: number
}

export type PastRun = Pick<RunRow, 'database_id' | 'schedule_id' | 'status' | 'created_at'>

// The log can be large, so lists leave it out.
const COLUMNS = `id, kind, status, trigger, actor, database_id, database_name, schedule_id, schedule_name,
  backup_id, input, steps, progress, summary, error, '' AS log, created_at, started_at, finished_at`

export class Runs {
  readonly #db: Db

  constructor(db: Db) {
    this.#db = db
  }

  create(run: NewRun, now = Date.now()): RunRow {
    const id = newId('run')
    this.#db.insert('runs', {
      id,
      kind: run.kind,
      status: 'queued',
      trigger: run.trigger,
      actor: run.actor,
      database_id: run.databaseId,
      database_name: run.databaseName,
      schedule_id: run.scheduleId ?? null,
      schedule_name: run.scheduleName ?? null,
      backup_id: run.backupId ?? null,
      input: JSON.stringify(run.input),
      steps: JSON.stringify(run.steps),
      created_at: now,
    })
    return this.require(id)
  }

  find(id: string): RunRow | undefined {
    return this.#db.get<RunRow>('SELECT * FROM runs WHERE id = ?', id)
  }

  require(id: string): RunRow {
    const row = this.find(id)
    if (!row) throw notFound('This run')
    return row
  }

  update(id: string, changes: Partial<Omit<RunRow, 'id'>>): void {
    this.#db.update('runs', id, changes)
  }

  list(filter: RunFilter): Page<Run> {
    const where = ['(created_at, id) < (?, ?)']
    const params: (string | number)[] = parseCursor(filter.before)
    const add = (sql: string, value?: string) => {
      where.push(sql)
      if (value !== undefined) params.push(value)
    }
    if (filter.databaseId) add('database_id = ?', filter.databaseId)
    if (filter.scheduleId) add('schedule_id = ?', filter.scheduleId)
    if (filter.kind) add('kind = ?', filter.kind)
    if (filter.status === 'problem') add("status IN ('failed', 'warning')")
    const rows = this.#db.all<RunRow>(
      `SELECT ${COLUMNS} FROM runs WHERE ${where.join(' AND ')} ORDER BY created_at DESC, id DESC LIMIT ?`,
      ...params,
      filter.limit + 1,
    )
    return toPage(rows, filter.limit, toRun)
  }

  active(): RunRow[] {
    return this.#db.all<RunRow>(
      `SELECT ${COLUMNS} FROM runs WHERE status IN ('queued', 'running') ORDER BY created_at`,
    )
  }

  /** The newest finished backup run of a database or schedule. */
  lastBackupRun(column: 'database_id' | 'schedule_id', id: string): RunRow | undefined {
    return this.#db.get<RunRow>(
      `SELECT ${COLUMNS} FROM runs
       WHERE ${column} = ? AND kind = 'backup' AND status IN ('succeeded', 'warning', 'failed')
       ORDER BY created_at DESC LIMIT 1`,
      id,
    )
  }

  backupRunsSince(since: number): PastRun[] {
    return this.#db.all(
      `SELECT database_id, schedule_id, status, created_at FROM runs
       WHERE kind = 'backup' AND created_at >= ? AND status IN ('succeeded', 'warning', 'failed')
       ORDER BY created_at`,
      since,
    )
  }

  isBusy(scheduleId: string): boolean {
    return (
      this.#db.get(
        "SELECT 1 FROM runs WHERE schedule_id = ? AND status IN ('queued', 'running')",
        scheduleId,
      ) !== undefined
    )
  }

  trim(): void {
    this.#db.run(
      'DELETE FROM runs WHERE created_at < (SELECT created_at FROM runs ORDER BY created_at DESC LIMIT 1 OFFSET ?)',
      KEEP_RUNS,
    )
  }
}

export function toRun(row: RunRow): Run {
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    trigger: row.trigger,
    actor: row.actor,
    databaseId: row.database_id,
    databaseName: row.database_name,
    scheduleId: row.schedule_id,
    scheduleName: row.schedule_name,
    backupId: row.backup_id,
    steps: JSON.parse(row.steps) as RunStep[],
    progress: row.progress,
    summary: row.summary,
    error: row.error ? (JSON.parse(row.error) as RunError) : null,
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  }
}

export const toRunDetail = (row: RunRow): RunDetail => ({
  ...toRun(row),
  log: row.log,
  logEnd: row.log.length,
})
