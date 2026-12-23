import { ChevronDown } from 'lucide-react'
import type { SelectHTMLAttributes } from 'react'

/** The browser's own list, which works everywhere, with an arrow that has room to breathe. */
export function Select({ className = '', ...props }: SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <span className={`relative block ${className}`}>
      <select {...props} className="control appearance-none truncate pr-10" />
      <ChevronDown
        aria-hidden
        className="pointer-events-none absolute top-1/2 right-3 size-5 -translate-y-1/2 text-muted"
      />
    </span>
  )
}
