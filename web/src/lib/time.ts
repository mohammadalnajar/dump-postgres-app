import { useSyncExternalStore } from 'react'

/** One clock for everything on the page that shows the passing of time. It stands still when nothing does. */
function createClock(interval: number) {
  let now = Date.now()
  const listeners = new Set<() => void>()
  let timer: ReturnType<typeof setInterval> | undefined
  return {
    subscribe(listener: () => void) {
      listeners.add(listener)
      timer ??= setInterval(() => {
        now = Date.now()
        for (const each of listeners) each()
      }, interval)
      return () => {
        listeners.delete(listener)
        if (listeners.size === 0) {
          clearInterval(timer)
          timer = undefined
        }
      }
    },
    /** A clock that stood still must not start with an old time. */
    wake() {
      if (listeners.size === 0) now = Date.now()
    },
    now: () => now,
  }
}
const minutes = createClock(20_000)
const seconds = createClock(1000)

/** The current time. `live` is for what is going on right now and counts seconds. */
export function useNow(live = false): number {
  const clock = live ? seconds : minutes
  clock.wake()
  return useSyncExternalStore(clock.subscribe, clock.now)
}

const formats = {
  /** 21 Dec, 03:00 */
  short: new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  }),
  /** Mon 21 Dec 2026, 03:00 */
  long: new Intl.DateTimeFormat('en-GB', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }),
  /** Mon, 21 Dec, 03:00 */
  thisYear: new Intl.DateTimeFormat('en-GB', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  }),
  exact: new Intl.DateTimeFormat('en-GB', { dateStyle: 'full', timeStyle: 'long' }),
}

export type TimeStyle = 'short' | 'long' | 'list' | 'exact'

/** In a list, the year only stands out when it is another one. */
export const formatTime = (at: number, style: TimeStyle = 'long'): string => {
  if (style !== 'list') return formats[style].format(at)
  return formats[new Date(at).getFullYear() === new Date().getFullYear() ? 'thisYear' : 'long'].format(at)
}

/** The same moment in the time zone of a schedule. */
export const formatInZone = (at: number, timezone: string): string =>
  new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone,
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  }).format(at)

/** "2026-12-21" as "Monday 21 December". */
export const formatDay = (date: string): string =>
  new Intl.DateTimeFormat('en-GB', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    timeZone: 'UTC',
  }).format(Date.parse(`${date}T12:00:00Z`))
