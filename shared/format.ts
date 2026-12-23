/** Wording and number formats that the pages, e-mails and logs share. */

const UNITS = ['B', 'KB', 'MB', 'GB', 'TB', 'PB']

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '–'
  let value = bytes
  let unit = 0
  while (value >= 999.5 && unit < UNITS.length - 1) {
    value /= 1000
    unit++
  }
  const digits = unit === 0 || value >= 100 ? 0 : value >= 10 ? 1 : 2
  return `${Number(value.toFixed(digits))} ${UNITS[unit]}`
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return 'under a second'
  const seconds = Math.round(ms / 1000)
  if (seconds < 60) return `${seconds} s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return seconds % 60 === 0 ? `${minutes} min` : `${minutes} min ${seconds % 60} s`
  const hours = Math.floor(minutes / 60)
  return minutes % 60 === 0 ? `${hours} h` : `${hours} h ${minutes % 60} min`
}

export const plural = (count: number, one: string, many = `${one}s`): string =>
  `${count.toLocaleString('en')} ${count === 1 ? one : many}`

/** "4 tables with 504 rows", or only "504 rows" when the backup has no tables. */
export function formatContents({ tables, rows }: { tables: number; rows: number | null }): string {
  if (tables === 0 && rows) return plural(rows, 'row')
  return `${plural(tables, 'table')}${rows === null ? '' : ` with ${plural(rows, 'row')}`}`
}

/** "in 5 min", "3 h ago", "yesterday": short enough for a table cell. */
export function formatRelative(at: number, now: number): string {
  const diff = at - now
  const size = Math.abs(diff)
  const minutes = Math.round(size / 60_000)
  if (size < 45_000) return diff > 0 ? 'in a moment' : 'just now'
  const text =
    minutes < 60
      ? `${minutes} min`
      : size < 36 * 3_600_000
        ? `${Math.round(size / 3_600_000)} h`
        : plural(Math.round(size / 86_400_000), 'day')
  return diff > 0 ? `in ${text}` : `${text} ago`
}

const dayFormats = new Map<string, Intl.DateTimeFormat>()

/** Calendar day in a time zone, as YYYY-MM-DD. */
export function dayKey(at: number, timezone: string): string {
  let format = dayFormats.get(timezone)
  if (!format) {
    // Making one of these takes far longer than using it.
    format = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    })
    dayFormats.set(timezone, format)
  }
  return format.format(at)
}

/** Joins words the way people write them: "a", "a and b", "a, b and c". */
export function joinWords(words: string[]): string {
  if (words.length <= 1) return words[0] ?? ''
  return `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`
}
