import type { RunDetail, RunStep, StepKey } from '../../shared/types.ts'
import { type RunRow, toRun } from '../data/runs.ts'
import { inContainer } from '../lib/system.ts'
import type { ErrorContext, Explained } from '../pg/errors.ts'
import type { Services } from '../services.ts'
import { RunLog } from './run-log.ts'

const PUBLISH_EVERY = 250
const SAVE_EVERY = 2000

/** Someone pressed "Stop". */
export class Cancelled extends Error {
  readonly by: string

  constructor(by: string) {
    super(`Stopped by ${by}`)
    this.name = 'Cancelled'
    this.by = by
  }
}

/** The app is stopping. */
export class Interrupted extends Error {
  constructor() {
    super('The app was stopped while this was running.')
    this.name = 'Interrupted'
  }
}

/** One run while it is being carried out: its steps, its progress and its log. */
export class Job {
  readonly signal: AbortSignal
  readonly warnings: string[] = []
  /** Set by the pipeline, so that a later error can name the right host and user. */
  context: ErrorContext = { inContainer }
  run: RunRow
  readonly #services: Services
  readonly #steps: RunStep[]
  readonly #log: RunLog
  #current: RunStep | undefined
  #published = 0
  #saved = 0

  constructor(services: Services, run: RunRow, signal: AbortSignal) {
    this.#services = services
    this.run = run
    this.signal = signal
    this.#steps = JSON.parse(run.steps)
    this.#log = new RunLog(services.config.timezone, run.log)
  }

  log(line: string): void {
    this.#log.add(line)
    this.#publishSoon()
  }

  /** Fraction of the current step, or null when it cannot be estimated. */
  progress(fraction: number | null): void {
    this.run.progress = fraction === null ? null : Math.min(1, Math.max(0, fraction))
    this.#publishSoon()
  }

  /** Carries out one step. `say` sets the sentence that is shown next to it. */
  async step<T>(key: StepKey, work: (say: (detail: string) => void) => Promise<T>): Promise<T> {
    this.signal.throwIfAborted()
    const step = this.#step(key)
    Object.assign(step, { status: 'running', startedAt: Date.now() })
    this.#current = step
    this.run.progress = null
    this.publish()
    try {
      const result = await work((detail) => {
        step.detail = detail
      })
      if (step.status === 'running') step.status = 'done'
      if (step.detail) this.#log.add(step.detail)
      return result
    } catch (error) {
      if (error instanceof Cancelled) Object.assign(step, { status: 'skipped', detail: 'Stopped.' })
      else step.status = 'failed'
      throw error
    } finally {
      step.finishedAt = Date.now()
      this.#current = undefined
      this.run.progress = null
      this.publish()
    }
  }

  skip(key: StepKey, detail?: string): void {
    Object.assign(this.#step(key), { status: 'skipped', detail })
    if (detail) this.#log.add(detail)
    this.publish()
  }

  /** The work goes on, but someone should look at this. */
  warn(message: string): void {
    this.warnings.push(message)
    if (this.#current) Object.assign(this.#current, { status: 'warning', detail: message })
    this.#log.add(`Warning: ${message}`)
  }

  start(): void {
    this.#save({ status: 'running', started_at: Date.now() })
  }

  finish(status: 'succeeded' | 'warning' | 'cancelled', summary: string): void {
    this.#close()
    this.#log.add(summary)
    this.#save({ status, summary, finished_at: Date.now(), progress: null })
  }

  fail(error: Explained, summary: string | null = null): void {
    this.#close()
    this.#log.add(error.hint ? `${error.message} ${error.hint}` : error.message)
    this.#save({
      status: 'failed',
      summary,
      error: JSON.stringify({ code: error.code, message: error.message, hint: error.hint }),
      finished_at: Date.now(),
      progress: null,
    })
  }

  /** The run as it is at this moment. What is saved can be two seconds old. */
  get detail(): RunDetail {
    return { ...toRun(this.run), log: this.#log.text(), logEnd: this.#log.written }
  }

  setBackup(id: string): void {
    this.#save({ backup_id: id })
  }

  #step(key: StepKey): RunStep {
    const step = this.#steps.find((candidate) => candidate.key === key)
    if (!step) throw new Error(`This run has no step "${key}".`)
    return step
  }

  /** Nothing goes on after the end: a step that never started was skipped, and one that was cut off failed. */
  #close(): void {
    for (const step of this.#steps) {
      if (step.status === 'pending') step.status = 'skipped'
      else if (step.status === 'running') Object.assign(step, { status: 'failed', finishedAt: Date.now() })
    }
  }

  #publishSoon(): void {
    if (Date.now() - this.#published >= PUBLISH_EVERY) this.publish()
  }

  publish(): void {
    this.#published = Date.now()
    if (this.#published - this.#saved >= SAVE_EVERY) {
      this.#save({ progress: this.run.progress })
      return
    }
    this.run.steps = JSON.stringify(this.#steps)
    this.#emit()
  }

  #save(changes: Partial<Omit<RunRow, 'id'>>): void {
    this.#saved = Date.now()
    const all = { ...changes, steps: JSON.stringify(this.#steps), log: this.#log.text() }
    this.#services.runs.update(this.run.id, all)
    Object.assign(this.run, all)
    this.#emit()
  }

  #emit(): void {
    const { bus } = this.#services
    const { text, from } = this.#log.takeNew()
    if (text) bus.emit({ type: 'log', runId: this.run.id, text, from })
    bus.emit({ type: 'run', run: toRun(this.run) })
  }
}
