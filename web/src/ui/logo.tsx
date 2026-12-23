import { CassetteTape } from 'lucide-react'

/** A cassette: the oldest way to keep a copy of something. */
export function Logo() {
  return (
    <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-ink text-surface">
      <CassetteTape aria-hidden className="size-5" />
    </span>
  )
}
