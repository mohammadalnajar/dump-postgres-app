import { formatDuration } from '../../shared/format.ts'
import type { RestoreInput } from '../../shared/schemas.ts'
import type { RunDetail, RunTrigger } from '../../shared/types.ts'
import type { BackupRow } from '../data/backups.ts'
import type { DatabaseRow } from '../data/databases.ts'
import { type NewRun, type RunRow, toRun, toRunDetail } from '../data/runs.ts'
import { optionsOf, type ScheduleRow } from '../data/schedules.ts'
import { AppError, errorMessage } from '../lib/errors.ts'
import { log } from '../lib/log.ts'
import { type Explained, explain } from '../pg/errors.ts'
import type { Services } from '../services.ts'
import { type BackupInput, backup, backupSteps } from './backup.ts'
import { copy, copySteps, requireOffsite } from './copy.ts'
import { Cancelled, Interrupted, Job } from './job.ts'
import { adviceAfterStop, checkRestore, restore, restoreSteps } from './restore.ts'
import { type VerifyInput, verify, verifySteps } from './verify.ts'

const PIPELINES = { backup, verify, restore, copy }

/** Told about every run of a schedule that has ended, to plan retries and send messages. */
export type AfterRun = (run: RunRow, outcome: { warnings: string[]; error: Explained | null }) => void

interface Active {
  job: Job
  controller: AbortController
  lock: string
  ended: Promise<void>
}

/**
 * Carries out runs, a few at a time. The queue is kept in the database, so work
 * that was waiting is still there after a restart.
 */
export class Runner {
  readonly #services: Services
  readonly #active = new Map<string, Active>()
  #accepting = false
  afterRun: AfterRun = () => {}

  constructor(services: Services) {
    this.#services = services
  }

  // ── Asking for work ──────────────────────────────────────────────────────

  backup(database: DatabaseRow, input: BackupInput, actor: string): RunRow {
    if (input.offsite) requireOffsite(this.#services)
    return this.#enqueue({
      kind: 'backup',
      trigger: 'manual',
      actor,
      databaseId: database.id,
      databaseName: database.name,
      input,
      steps: backupSteps(input, false),
    })
  }

  scheduledBackup(schedule: ScheduleRow, trigger: RunTrigger, actor: string | null = null): RunRow {
    const input: BackupInput = {
      options: optionsOf(schedule),
      testRestore: schedule.test_restore === 1,
      offsite: schedule.offsite === 1,
      note: null,
    }
    return this.#enqueue({
      kind: 'backup',
      trigger,
      actor,
      databaseId: schedule.database_id,
      databaseName: schedule.database_name,
      scheduleId: schedule.id,
      scheduleName: schedule.name,
      input,
      steps: backupSteps(input, true),
    })
  }

  verify(row: BackupRow, input: VerifyInput, actor: string): RunRow {
    return this.#enqueue(this.#aboutBackup('verify', row, actor, input, verifySteps(input, row)))
  }

  copy(row: BackupRow, actor: string): RunRow {
    requireOffsite(this.#services)
    if (row.local === 0) throw new AppError(409, 'file-gone', 'There is no local file to copy.')
    return this.#enqueue(this.#aboutBackup('copy', row, actor, {}, copySteps()))
  }

  restore(row: BackupRow, input: RestoreInput, actor: string): RunRow {
    const target = this.#services.databases.require(input.databaseId)
    checkRestore(input, row, target)
    return this.#enqueue({
      ...this.#aboutBackup('restore', row, actor, input, restoreSteps(input, row)),
      databaseId: target.id,
      databaseName: input.mode === 'new' ? input.dbname : target.name,
    })
  }

  #aboutBackup(
    kind: NewRun['kind'],
    row: BackupRow,
    actor: string,
    input: unknown,
    steps: NewRun['steps'],
  ): NewRun {
    return {
      kind,
      trigger: 'manual',
      actor,
      databaseId: row.database_id,
      databaseName: row.database_name,
      backupId: row.id,
      input,
      steps,
    }
  }

  #enqueue(input: NewRun): RunRow {
    const row = this.#services.runs.create(input)
    this.#services.bus.emit({ type: 'run', run: toRun(row) })
    // Later, so that the caller has the run before its first step begins.
    setImmediate(() => this.#pump())
    return row
  }

  // ── Doing it ─────────────────────────────────────────────────────────────

  /** Starts working. Runs that were cut off by the last stop are closed first. */
  start(): void {
    const { runs } = this.#services
    for (const { id, status } of runs.active())
      if (status === 'running') this.#settleInterrupted(runs.require(id))
    this.#accepting = true
    this.#pump()
  }

  /** Stops all work. Returns when the PostgreSQL programs have ended. */
  async stop(): Promise<void> {
    this.#accepting = false
    const running = [...this.#active.values()]
    for (const { controller } of running) controller.abort(new Interrupted())
    await Promise.all(running.map(({ ended }) => ended))
  }

  cancel(id: string, actor: string): void {
    const row = this.#services.runs.require(id)
    const active = this.#active.get(id)
    if (active) {
      active.controller.abort(new Cancelled(actor))
    } else if (row.status === 'queued') {
      const job = new Job(this.#services, row, new AbortController().signal)
      job.finish('cancelled', `Stopped by ${actor} before it started.`)
      this.#tellAfter(job, null)
    } else {
      throw new AppError(409, 'already-ended', 'This run has already ended.')
    }
  }

  detail(id: string): RunDetail {
    return this.#active.get(id)?.job.detail ?? toRunDetail(this.#services.runs.require(id))
  }

  /** Waits until nothing is running or waiting. For tests and a clean stop. */
  async idle(): Promise<void> {
    while (this.#active.size > 0 || this.#services.runs.active().length > 0) {
      await Promise.race([
        ...[...this.#active.values()].map(({ ended }) => ended),
        new Promise((r) => setTimeout(r, 50)),
      ])
    }
  }

  #pump(): void {
    if (!this.#accepting) return
    const { config, runs } = this.#services
    for (const row of runs.active()) {
      if (this.#active.size >= config.maxConcurrentRuns) return
      if (row.status !== 'queued' || this.#active.has(row.id)) continue
      const lock = lockOf(row)
      if ([...this.#active.values()].some((other) => other.lock === lock)) continue
      const controller = new AbortController()
      const job = new Job(this.#services, runs.require(row.id), controller.signal)
      const ended = this.#execute(job, controller).finally(() => {
        this.#active.delete(row.id)
        this.#pump()
      })
      this.#active.set(row.id, { job, controller, lock, ended })
    }
  }

  async #execute(job: Job, controller: AbortController): Promise<void> {
    const { runTimeoutMs } = this.#services.config
    const row = job.run
    const timer = setTimeout(() => {
      controller.abort(
        new AppError(
          504,
          'too-long',
          `This was stopped because it took longer than ${formatDuration(runTimeoutMs)}.`,
          {
            hint: 'Set RUN_TIMEOUT_HOURS to a higher number if the database is very large.',
          },
        ),
      )
    }, runTimeoutMs)
    let error: Explained | null = null
    try {
      job.start()
      const summary = await PIPELINES[row.kind](job, this.#services)
      job.finish(job.warnings.length > 0 ? 'warning' : 'succeeded', job.warnings[0] ?? summary)
    } catch (problem) {
      if (problem instanceof Interrupted) {
        this.#settleInterrupted(row)
        return
      }
      if (problem instanceof Cancelled) {
        job.finish('cancelled', `${problem.message}.`)
      } else {
        error = explain(problem, job.context)
        job.fail(error)
        // The stack is only useful for mistakes in this app, not for a wrong password.
        const unexpected =
          error.code === 'unknown' && problem instanceof Error && problem.name !== 'PgProcessError'
        log.warn('run failed', {
          run: row.id,
          kind: row.kind,
          database: row.database_name,
          reason: error.message,
          stack: unexpected ? (problem as Error).stack : undefined,
        })
      }
    } finally {
      clearTimeout(timer)
    }
    this.#tellAfter(job, error)
  }

  #settleInterrupted(row: RunRow): void {
    const job = new Job(this.#services, row, new AbortController().signal)
    const error: Explained = {
      code: 'interrupted',
      message: 'The app was stopped while this was running.',
      hint: row.kind === 'restore' ? adviceAfterStop(JSON.parse(row.input)) : undefined,
      retry: true,
    }
    job.fail(error)
    this.#tellAfter(job, error)
  }

  #tellAfter(job: Job, error: Explained | null): void {
    try {
      this.afterRun(job.run, { warnings: job.warnings, error })
    } catch (problem) {
      log.error('could not finish the work after a run', { run: job.run.id, reason: errorMessage(problem) })
    }
  }
}

/** Two runs with the same lock never run at the same time. */
function lockOf(row: RunRow): string {
  // Two dumps of one database would only slow each other down, and a restore must be alone.
  return row.kind === 'verify' || row.kind === 'copy'
    ? `backup:${row.backup_id}`
    : `database:${row.database_id}`
}
