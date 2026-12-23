import { Check, Copy } from 'lucide-react'
import { type ReactNode, useEffect, useState } from 'react'
import { formatRelative } from '../../../shared/format.ts'
import { formatTime, useNow } from '../lib/time.ts'
import { IconButton } from './button.tsx'

/** "3 h ago", with the exact time for those who want to know. */
export function Ago({ at }: { at: number }) {
  const now = useNow()
  return (
    <time dateTime={new Date(at).toISOString()} title={formatTime(at, 'exact')} className="whitespace-nowrap">
      {formatRelative(at, now)}
    </time>
  )
}

export function At({ at, style = 'long' }: { at: number; style?: 'short' | 'long' }) {
  return (
    <time dateTime={new Date(at).toISOString()} title={formatTime(at, 'exact')}>
      {formatTime(at, style)}
    </time>
  )
}

export function CopyButton({ text, label = 'Copy' }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 2000)
    return () => clearTimeout(timer)
  }, [copied])
  return (
    <>
      <IconButton
        icon={copied ? Check : Copy}
        label={label}
        onClick={async () => setCopied(await copyText(text))}
      />
      <span role="status" className="sr-only">
        {copied ? 'Copied' : ''}
      </span>
    </>
  )
}

/** The clipboard only works over https and on localhost. Without it, an old way still does. */
async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    const area = document.createElement('textarea')
    area.value = text
    area.className = 'fixed opacity-0'
    const parent = document.querySelector('dialog[open]') ?? document.body
    parent.append(area)
    area.select()
    const done = document.execCommand('copy')
    area.remove()
    return done
  }
}

/** Text that is meant for a terminal or a file. */
export function Code({ text, label }: { text: string; label: string }) {
  return (
    <div className="flex items-start gap-1 rounded-lg bg-sunken py-0.5 pr-0.5 pl-3">
      <pre className="min-w-0 flex-1 overflow-x-auto py-2.5 font-mono text-sm break-words whitespace-pre-wrap">
        {text}
      </pre>
      <CopyButton text={text} label={label} />
    </div>
  )
}

/** Names with their values, in two columns where there is room. */
export function Facts({ items }: { items: (readonly [string, ReactNode] | null | false)[] }) {
  return (
    <dl className="grid gap-x-6 sm:grid-cols-[minmax(9rem,auto)_1fr]">
      {items
        .filter((item) => !!item)
        .map(([name, value]) => (
          <div
            key={name}
            className="grid border-t border-line py-2.5 first:border-t-0 sm:col-span-2 sm:grid-cols-subgrid"
          >
            <dt className="text-muted">{name}</dt>
            <dd className="min-w-0 break-words">{value}</dd>
          </div>
        ))}
    </dl>
  )
}

export function Meter({ fraction, label }: { fraction: number | null; label: string }) {
  return fraction === null ? (
    <progress aria-label={label} className="meter" />
  ) : (
    <progress aria-label={label} className="meter" max={1} value={fraction} />
  )
}
