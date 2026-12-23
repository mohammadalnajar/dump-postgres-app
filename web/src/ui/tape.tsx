import { type KeyboardEvent, useRef, useState } from 'react'
import { plural } from '../../../shared/format.ts'
import type { Day } from '../../../shared/types.ts'
import { formatDay } from '../lib/time.ts'

/** What one day says when somebody points at it. */
function describeDay(day: Day): string {
  const parts = []
  if (day.good > 0) parts.push(`${plural(day.good, 'backup')}${day.warned > 0 ? ', with a warning' : ''}`)
  if (day.failed > 0) parts.push(`${day.failed} failed`)
  return parts.join(', ') || 'No backup'
}

/** The whole strip in one sentence, for people who cannot see it. */
export function describeTape(days: Day[]): string {
  const count = (state: Day['state']) => days.filter((day) => day.state === state).length
  const good = count('good') + count('warning')
  const failed = count('failed')
  return `Last ${days.length} days: a good backup on ${plural(good, 'day')}${failed > 0 ? `, only failed ones on ${plural(failed, 'day')}` : ''}, none on ${plural(count('none'), 'day')}.`
}

/**
 * The last 30 days of one database, like a strip of tape: one mark per day.
 *
 * Every state has its own shape, so the strip works without colour. A full bar
 * is a good day, a bar with a dot (an exclamation mark) is a day with a warning
 * or on which one of the schedules failed, a hollow bar is a day on which every
 * backup failed, and a flat line is a day without one.
 */
export function Tape({ days, interactive = false }: { days: Day[]; interactive?: boolean }) {
  const [active, setActive] = useState<number | null>(null)
  const ref = useRef<HTMLDivElement>(null)
  const day = active === null ? undefined : days[active]

  const move = (event: KeyboardEvent) => {
    const step = { ArrowLeft: -1, ArrowRight: 1, Home: -days.length, End: days.length }[event.key]
    if (step === undefined) return
    event.preventDefault()
    setActive(Math.min(days.length - 1, Math.max(0, (active ?? days.length - 1) + step)))
  }

  return (
    <div className="relative">
      <div
        ref={ref}
        {...(interactive
          ? {
              role: 'slider',
              tabIndex: 0,
              'aria-label': describeTape(days),
              'aria-valuemin': 1,
              'aria-valuemax': days.length,
              'aria-valuenow': (active ?? days.length - 1) + 1,
              'aria-valuetext': describe(days[active ?? days.length - 1]),
              onFocus: () => setActive((old) => old ?? days.length - 1),
              onBlur: () => setActive(null),
              onKeyDown: move,
            }
          : { role: 'img', 'aria-label': describeTape(days) })}
        onPointerLeave={() => setActive(null)}
        className="flex h-9 items-stretch rounded-md"
      >
        {days.map((each, index) => (
          <span
            key={each.date}
            onPointerEnter={() => setActive(index)}
            className={`tape-day ${index === active ? 'tape-day-active' : ''}`}
            data-state={each.state}
          />
        ))}
      </div>
      {day && active !== null && (
        <div
          aria-hidden
          className="pointer-events-none absolute bottom-full z-10 mb-1.5 rounded-lg bg-ink px-3 py-1.5 text-sm whitespace-nowrap text-surface"
          style={
            active < days.length / 2
              ? { left: `${(active / days.length) * 100}%` }
              : { right: `${((days.length - 1 - active) / days.length) * 100}%` }
          }
        >
          <span className="block font-semibold">{describeDay(day)}</span>
          <span className="block opacity-80">{formatDay(day.date)}</span>
        </div>
      )}
    </div>
  )
}

const describe = (day: Day | undefined) => (day ? `${formatDay(day.date)}: ${describeDay(day)}` : '')

const KEY: [Day['state'], string][] = [
  ['good', 'Good backup'],
  ['warning', 'With a problem'],
  ['failed', 'Failed'],
  ['none', 'No backup'],
]

/** Says what the marks mean. Only names the ones that can be seen. */
export function TapeKey({ days }: { days: Day[] }) {
  const present = new Set(days.map((day) => day.state))
  return (
    <ul className="flex flex-wrap gap-x-5 gap-y-1 text-sm text-muted">
      {KEY.filter(([state]) => present.has(state)).map(([state, label]) => (
        <li key={state} className="flex items-center gap-2">
          <span aria-hidden className="flex h-4 w-2.5">
            <span className="tape-day" data-state={state} />
          </span>
          {label}
        </li>
      ))}
    </ul>
  )
}
