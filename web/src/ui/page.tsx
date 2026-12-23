import { ArrowLeft, RotateCw } from 'lucide-react'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import { Link } from 'react-router'
import { type ApiError, toApiError } from '../lib/api.ts'
import { settings } from '../lib/settings.ts'
import { Button } from './button.tsx'
import { Notice } from './state.tsx'

/** The frame of a page: its title, the way back, and what can be done here. */
export function Page({
  title,
  heading,
  lead,
  back,
  actions,
  children,
  narrow = false,
}: {
  /** Shown in the browser tab, and on the page when there is no other heading. */
  title: string
  heading?: ReactNode
  lead?: ReactNode
  back?: { to: string; label: string }
  actions?: ReactNode
  children: ReactNode
  narrow?: boolean
}) {
  const ref = useRef<HTMLHeadingElement>(null)
  useEffect(() => {
    document.title = `${title} – ${settings.title}`
  }, [title])
  // After a page change the focus goes to the heading, so that a screen reader starts there.
  useEffect(() => ref.current?.focus({ preventScroll: true }), [])
  return (
    <div className={narrow ? 'mx-auto w-full max-w-2xl' : ''}>
      {back && (
        <Link
          to={back.to}
          className="-ml-2 mb-2 inline-flex min-h-11 items-center gap-1.5 rounded-lg px-2 text-muted no-underline hover:text-ink"
        >
          <ArrowLeft aria-hidden className="size-4" />
          {back.label}
        </Link>
      )}
      <header className="mb-6 flex flex-wrap items-start justify-between gap-x-6 gap-y-4">
        <div className="min-w-0 max-w-full">
          <h1 ref={ref} tabIndex={-1} className="text-[1.75rem]/9">
            {heading ?? title}
          </h1>
          {lead && <div className="mt-1.5 max-w-[65ch] text-muted">{lead}</div>}
        </div>
        {actions && <div className="flex flex-wrap gap-2">{actions}</div>}
      </header>
      {children}
    </div>
  )
}

export function Section({
  title,
  lead,
  action,
  children,
}: {
  title: string
  lead?: ReactNode
  action?: ReactNode
  children: ReactNode
}) {
  return (
    <section className="mt-8 first:mt-0">
      <div className="mb-3">
        <div className="flex min-h-11 flex-wrap items-center justify-between gap-x-4 gap-y-2">
          <h2 className="text-xl/7">{title}</h2>
          {action}
        </div>
        {lead && <p className="-mt-1 max-w-[65ch] text-muted">{lead}</p>}
      </div>
      {children}
    </section>
  )
}

/** What a list shows before there is anything in it. */
export function Empty({
  title,
  children,
  action,
}: {
  title: string
  children?: ReactNode
  action?: ReactNode
}) {
  return (
    <div className="panel flex flex-col items-start gap-3 p-6">
      <div>
        <p className="font-semibold">{title}</p>
        {children && <div className="mt-1 max-w-[60ch] text-muted">{children}</div>}
      </div>
      {action}
    </div>
  )
}

export function Problem({ error, title, retry }: { error: unknown; title?: string; retry?: () => void }) {
  const { message, hint }: ApiError = toApiError(error)
  return (
    <Notice
      state="bad"
      role="alert"
      title={title ?? message}
      action={
        retry && (
          <Button icon={RotateCw} onClick={retry}>
            Try again
          </Button>
        )
      }
    >
      {title && <p>{message}</p>}
      {hint && <p>{hint}</p>}
    </Notice>
  )
}

/** Shows what a page needs once it is there. Keeps old data on screen while it is loaded again. */
export function Load<T>({
  query,
  children,
  form = false,
  problem = (content) => content,
}: {
  query: { data: T | undefined; error: unknown; isFetching: boolean; refetch: () => unknown }
  children: (data: T) => ReactNode
  /** A form must start with what is saved now. Starting with older data would save that again. */
  form?: boolean
  /** Puts a frame around the message when loading failed. */
  problem?: (content: ReactNode) => ReactNode
}) {
  const [started, setStarted] = useState(!form)
  const current = query.data !== undefined && !query.isFetching && !query.error
  if (!started && current) setStarted(true)
  if (query.data !== undefined && (started || current)) return children(query.data)
  if (query.error && !query.isFetching)
    return problem(<Problem error={query.error} retry={() => query.refetch()} />)
  return problem(<Loading />)
}

/** Only appears after a moment, because most answers are faster than that. */
export function Loading() {
  return (
    <div role="status" className="grid gap-3 opacity-0 [animation:appear_.2s_.4s_forwards]">
      <span className="sr-only">Loading</span>
      <div className="h-24 rounded-xl bg-sunken" />
      <div className="h-24 rounded-xl bg-sunken/70" />
      <div className="h-24 rounded-xl bg-sunken/40" />
    </div>
  )
}
