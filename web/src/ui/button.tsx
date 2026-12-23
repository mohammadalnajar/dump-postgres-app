import { LoaderCircle, type LucideIcon } from 'lucide-react'
import type { ButtonHTMLAttributes, ReactNode } from 'react'
import { Link, type LinkProps } from 'react-router'

export type Look = 'primary' | 'secondary' | 'quiet' | 'danger'

const BASE =
  'inline-flex min-h-11 max-w-full shrink-0 items-center justify-center gap-2 rounded-lg px-4 py-2 text-center font-semibold no-underline transition-colors aria-disabled:opacity-60 disabled:opacity-60'
const LOOKS: Record<Look, string> = {
  primary: 'bg-ink text-surface hover:bg-ink/85',
  secondary: 'border border-edge bg-surface text-ink hover:bg-sunken',
  quiet: 'text-ink hover:bg-sunken',
  danger: 'bg-bad text-surface hover:bg-bad/85',
}

interface Shared {
  look?: Look
  icon?: LucideIcon
  children: ReactNode
  className?: string
}

export function Button({
  look = 'secondary',
  icon: Icon,
  busy = false,
  children,
  className = '',
  onClick,
  type = 'button',
  ...props
}: Shared & { busy?: boolean } & Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'className' | 'children'>) {
  return (
    <button
      type={type}
      className={`${BASE} ${LOOKS[look]} ${className}`}
      // A disabled button would lose the focus, so a busy one only ignores clicks.
      aria-disabled={busy || undefined}
      onClick={(event) => {
        if (busy) event.preventDefault()
        else onClick?.(event)
      }}
      {...props}
    >
      {busy ? (
        <LoaderCircle aria-hidden className="size-5 motion-safe:animate-spin" />
      ) : (
        Icon && <Icon aria-hidden className="size-5" />
      )}
      {children}
    </button>
  )
}

export function ButtonLink({
  look = 'secondary',
  icon: Icon,
  children,
  className = '',
  ...props
}: Shared & Omit<LinkProps, 'className' | 'children'>) {
  return (
    <Link className={`${BASE} ${LOOKS[look]} ${className}`} {...props}>
      {Icon && <Icon aria-hidden className="size-5" />}
      {children}
    </Link>
  )
}

/** A button that is only an icon. The label is spoken, and shown when the pointer rests on it. */
export function IconButton({
  icon: Icon,
  label,
  className = '',
  ...props
}: { icon: LucideIcon; label: string } & Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children'>) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      className={`inline-flex size-11 shrink-0 items-center justify-center rounded-lg text-muted transition-colors hover:bg-sunken hover:text-ink ${className}`}
      {...props}
    >
      <Icon aria-hidden className="size-5" />
    </button>
  )
}
