import { Circle, CircleCheck, CircleX, LoaderCircle, type LucideIcon, TriangleAlert } from 'lucide-react'
import type { ReactNode } from 'react'
import type { State } from '../lib/words.ts'

const ICONS: Record<State, LucideIcon> = {
  good: CircleCheck,
  warn: TriangleAlert,
  bad: CircleX,
  live: LoaderCircle,
  none: Circle,
}
const TEXT: Record<State, string> = {
  good: 'text-good',
  warn: 'text-warn',
  bad: 'text-bad',
  live: 'text-live',
  none: 'text-muted',
}
const SOFT: Record<State, string> = {
  good: 'bg-good-soft',
  warn: 'bg-warn-soft',
  bad: 'bg-bad-soft',
  live: 'bg-live-soft',
  none: 'bg-sunken',
}

/** The icon of a state. Every state has its own shape, so it can be read without colour. */
export function StateIcon({ state, className = 'size-5' }: { state: State; className?: string }) {
  const Icon = ICONS[state]
  return (
    <Icon
      aria-hidden
      className={`shrink-0 ${TEXT[state]} ${state === 'live' ? 'motion-safe:animate-spin' : ''} ${className}`}
    />
  )
}

export function StateLabel({ state, children }: { state: State; children: ReactNode }) {
  return (
    <span className={`inline-flex items-center gap-1.5 align-bottom font-semibold ${TEXT[state]}`}>
      <StateIcon state={state} className="size-[1.15em]" />
      {children}
    </span>
  )
}

/** A box with a message that somebody should read. */
export function Notice({
  state,
  title,
  children,
  action,
  role,
}: {
  state: State
  title?: ReactNode
  children?: ReactNode
  action?: ReactNode
  role?: 'alert' | 'status'
}) {
  return (
    <div role={role} className={`flex flex-wrap items-start gap-x-3 gap-y-2 rounded-xl p-4 ${SOFT[state]}`}>
      <StateIcon state={state} className="mt-0.5 size-5" />
      <div className="min-w-0 flex-1 basis-56 break-words">
        {title && <p className="font-semibold">{title}</p>}
        {children}
      </div>
      {action}
    </div>
  )
}
