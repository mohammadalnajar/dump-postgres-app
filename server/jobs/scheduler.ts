import { formatDuration } from '../../shared/format.ts'
import type { RunRow } from '../data/runs.ts'
import type { ScheduleRow } from '../data/schedules.ts'
import { errorMessage } from '../lib/errors.ts'
import { log } from '../lib/log.ts'
import type { Alert } from '../notify/notifier.ts'
import type { Explained } from '../pg/errors.ts'
import type { Services } from '../services.ts'
import type { Runner } from './runner.ts'

const TICK = 15_000
const MINUTE = 60_000
/** After a failure: once after 2 minutes, and once more after another 10. */
const RETRY_AFTER = [2 * MINUTE, 10 * MINUTE]
/** A backup that starts later than this was missed, for example because the server was off. */
const LATE = 10 * MINUTE
/** A problem that goes on is reported again after this time, not with every run. */
const REMIND_AFTER = 23 * 60 * MINUTE

const WARNING = 1
const FAILURE = 2

/** Starts backups when they are due, tries again after failures, and tells people when that did not help. */
export class Scheduler {
  readonly #services: Services
  readonly #runner: Runner
  #timer: NodeJS.Timeout | undefined

  constructor(services: Services, runner: Runner) {
    this.#services = services
    this.#runner = runner
    runner.afterRun = (run, outcome) => this.#afterRun(run, outcome.warnings, outcome.error)
  }

  start(): void {
    this.tick()
    this.#timer = setInterval(() => this.tick(), TICK)
  }

  stop(): void {
    clearInterval(this.#timer)
  }

  tick(now = Date.now()): void {
    const { runs, schedules } = this.#services
    for (const schedule of schedules.due(now)) {
      try {
        const regular = schedule.next_run_at !== null && schedule.next_run_at <= now
        const late = regular && now - schedule.next_run_at! > LATE
        if (regular) schedules.advance(schedule, now)
        // A new regular run replaces a retry that was still waiting.
        schedules.setRetry(schedule.id, regular ? 0 : schedule.attempt, null)
        if (runs.isBusy(schedule.id)) {
          log.warn('skipped a backup because the previous one is still running', { schedule: schedule.name })
          continue
        }
        this.#runner.scheduledBackup(schedule, regular ? (late ? 'catch-up' : 'schedule') : 'retry')
        this.#services.bus.emit({ type: 'changed', topics: ['schedules'] })
      } catch (error) {
        log.error('could not start a scheduled backup', {
          schedule: schedule.name,
          reason: errorMessage(error),
        })
      }
    }
  }

  #afterRun(run: RunRow, warnings: string[], error: Explained | null, now = Date.now()): void {
    if (run.kind !== 'backup') return
    if (!run.schedule_id) {
      this.#afterBackupByHand(run, warnings, error)
      return
    }
    const { schedules } = this.#services
    const schedule = schedules.find(run.schedule_id)
    if (!schedule) return

    if (error) {
      const wait = RETRY_AFTER[schedule.attempt]
      if (error.retry && wait !== undefined && schedule.enabled === 1) {
        // After a restart of the app there is nothing to wait for. It still counts as an attempt: a
        // backup that brings the whole server down must not be started again for ever.
        schedules.setRetry(
          schedule.id,
          schedule.attempt + 1,
          now + (error.code === 'interrupted' ? MINUTE : wait),
        )
      } else {
        schedules.setRetry(schedule.id, 0, null)
        this.#alert(schedule, FAILURE, failureAlert(run, schedule.name, error, schedule.attempt + 1), now)
      }
    } else if (run.status !== 'cancelled') {
      schedules.setRetry(schedule.id, 0, null)
      if (schedule.heartbeat_url) void this.#heartbeat(schedule.heartbeat_url, schedule.name)
      if (warnings.length > 0) this.#alert(schedule, WARNING, warningAlert(run, schedule.name, warnings), now)
      else this.#allGood(run, schedule)
    }
    this.#services.bus.emit({ type: 'changed', topics: ['schedules', 'databases'] })
  }

  /** Nothing tries this again and no earlier message was about it, so the outcome is always news. */
  #afterBackupByHand(run: RunRow, warnings: string[], error: Explained | null): void {
    const { notifier } = this.#services
    const source = `Started by ${run.actor ?? 'someone'}`
    if (error) notifier.send(failureAlert(run, source, error))
    // The one who stopped it knows that already.
    else if (run.status === 'cancelled') return
    else if (warnings.length > 0) notifier.send(warningAlert(run, source, warnings))
    else notifier.send(goodAlert(run, source))
  }

  #alert(schedule: ScheduleRow, level: number, alert: Alert, now: number): void {
    const isNews = level > schedule.alert_level || now - (schedule.alerted_at ?? 0) > REMIND_AFTER
    if (!isNews) return
    this.#services.schedules.setAlert(schedule.id, level, now)
    this.#services.notifier.send(alert)
  }

  #allGood(run: RunRow, schedule: ScheduleRow): void {
    const recovered = schedule.alert_level > 0
    if (recovered) this.#services.schedules.setAlert(schedule.id, 0, null)
    this.#services.notifier.send(goodAlert(run, schedule.name, recovered))
  }

  async #heartbeat(url: string, name: string): Promise<void> {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(10_000) })
      await response.body?.cancel()
      if (!response.ok) throw new Error(`it answered with status ${response.status}`)
    } catch (error) {
      log.warn('the heartbeat address could not be called', { schedule: name, reason: errorMessage(error) })
    }
  }
}

const facts = (run: RunRow) => ({
  database: run.database_name,
  schedule: run.schedule_name,
  status: run.status,
  runId: run.id,
})

// "source" is the schedule or the person that started the backup.

function goodAlert(run: RunRow, source: string, recovered = false): Alert {
  return {
    event: recovered ? 'backup.recovered' : 'backup.succeeded',
    title: recovered
      ? `Backups of ${run.database_name} work again`
      : `Backup of ${run.database_name} finished`,
    body: [`${source}: ${run.summary ?? 'finished.'}`],
    path: `/activity/${run.id}`,
    data: facts(run),
  }
}

function failureAlert(run: RunRow, source: string, error: Explained, attempts = 1): Alert {
  const tries = attempts > 1 ? [`It was tried ${attempts} times.`] : []
  return {
    event: 'backup.failed',
    title: `Backup of ${run.database_name} failed`,
    body: [`${source}: ${error.message}`, ...(error.hint ? [error.hint] : []), ...tries],
    path: `/activity/${run.id}`,
    data: { ...facts(run), error: error.message, hint: error.hint },
  }
}

function warningAlert(run: RunRow, source: string, warnings: string[]): Alert {
  const took = run.finished_at && run.started_at ? formatDuration(run.finished_at - run.started_at) : null
  return {
    event: 'backup.warning',
    title: `Backup of ${run.database_name} needs attention`,
    body: [`${source}: the backup was made${took ? ` in ${took}` : ''}, but:`, ...warnings],
    path: `/activity/${run.id}`,
    data: { ...facts(run), warnings },
  }
}
