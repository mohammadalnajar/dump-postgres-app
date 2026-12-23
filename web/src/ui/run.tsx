import { Link } from 'react-router'
import { formatDuration } from '../../../shared/format.ts'
import type { Run, RunStep, StepStatus } from '../../../shared/types.ts'
import { useNow } from '../lib/time.ts'
import { isActive, RUN_STATUS, runTitle, STEPS, type State } from '../lib/words.ts'
import { Ago, Meter } from './bits.tsx'
import { StateIcon, StateLabel } from './state.tsx'

/** One line in a list of runs. The whole line leads to the run. */
export function RunLine({ run }: { run: Run }) {
  const { label, state } = RUN_STATUS[run.status]
  const took = run.startedAt && run.finishedAt ? formatDuration(run.finishedAt - run.startedAt) : null
  return (
    <li className="relative flex items-start gap-3 px-4 py-3 hover:bg-sunken/60">
      <StateIcon state={state} className="mt-0.5 size-5" />
      <div className="min-w-0 flex-1">
        <Link
          to={`/activity/${run.id}`}
          className="rounded font-semibold no-underline after:absolute after:inset-0 hover:underline"
        >
          {runTitle(run)}
        </Link>
        <p className="line-clamp-2 text-muted">
          {/* What a stopped run says starts with the same word. */}
          {run.status === 'succeeded' || run.status === 'cancelled' ? '' : `${label}. `}
          {run.error?.message ?? run.summary ?? (isActive(run) ? currentStep(run) : '')}
        </p>
      </div>
      <p className="shrink-0 text-right text-muted">
        <Ago at={run.finishedAt ?? run.createdAt} />
        {took && <span className="block text-sm">{took}</span>}
      </p>
    </li>
  )
}

const currentStep = (run: Run) => {
  const step = run.steps.find((each) => each.status === 'running')
  return step ? `${STEPS[step.key]}…` : ''
}

/** A run that is going on right now, with how far it is. */
export function LiveRun({ run }: { run: Run }) {
  const now = useNow(true)
  const waiting = run.status === 'queued'
  return (
    <div className="panel relative p-4 hover:bg-sunken/60">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4">
        <Link
          to={`/activity/${run.id}`}
          className="rounded font-semibold no-underline after:absolute after:inset-0 hover:underline"
        >
          {runTitle(run)}
        </Link>
        <StateLabel state={waiting ? 'none' : 'live'}>
          {waiting ? 'Waiting for its turn' : currentStep(run) || 'Starting…'}
        </StateLabel>
      </div>
      {!waiting && (
        <div className="mt-3">
          <Meter fraction={run.progress} label={`${runTitle(run)}: progress of this step`} />
          <p className="mt-1.5 text-sm text-muted">
            {run.progress !== null && `${Math.round(run.progress * 100)}% of this step. `}
            {run.startedAt && `Running for ${formatDuration(Math.max(1000, now - run.startedAt))}.`}
          </p>
        </div>
      )}
    </div>
  )
}

const STEP_STATE: Record<StepStatus, State> = {
  pending: 'none',
  running: 'live',
  done: 'good',
  warning: 'warn',
  failed: 'bad',
  skipped: 'none',
}
const STEP_WORD: Record<StepStatus, string> = {
  pending: 'Not started',
  running: 'Running',
  done: 'Done',
  warning: 'Done with a warning',
  failed: 'Failed',
  skipped: 'Skipped',
}

export function Steps({ steps, progress }: { steps: RunStep[]; progress: number | null }) {
  const now = useNow(steps.some((step) => step.status === 'running'))
  return (
    <ol className="panel divide-y divide-line">
      {steps.map((step) => (
        <li key={step.key} className="flex items-start gap-3 px-4 py-3">
          <StateIcon state={STEP_STATE[step.status]} className="mt-0.5 size-5" />
          <div className="min-w-0 flex-1">
            <p
              className={
                step.status === 'pending' || step.status === 'skipped' ? 'text-muted' : 'font-semibold'
              }
            >
              {STEPS[step.key]}
              <span className="sr-only">: {STEP_WORD[step.status]}</span>
            </p>
            {step.detail && <p className="text-muted">{step.detail}</p>}
            {step.status === 'running' && (
              <div className="mt-2 max-w-md">
                <Meter fraction={progress} label={`${STEPS[step.key]}: progress`} />
              </div>
            )}
          </div>
          {step.startedAt && step.status !== 'skipped' && (
            <span className="shrink-0 text-muted">
              {step.status === 'running'
                ? formatDuration(Math.max(1000, now - step.startedAt))
                : step.finishedAt && step.finishedAt - step.startedAt >= 1000
                  ? formatDuration(step.finishedAt - step.startedAt)
                  : ''}
            </span>
          )}
        </li>
      ))}
    </ol>
  )
}
