import { dayKey, joinWords, plural } from './format.ts'
import type { RetentionPolicy } from './schemas.ts'

export interface RetentionItem {
  id: string
  createdAt: number
  pinned: boolean
}

export const KEEP_EVERYTHING: RetentionPolicy = { keepLast: 0, keepDays: 0, daily: 0, weekly: 0, monthly: 0 }

export const RETENTION_PRESETS = {
  balanced: { keepLast: 3, keepDays: 0, daily: 7, weekly: 4, monthly: 12 },
  month: { keepLast: 0, keepDays: 30, daily: 0, weekly: 0, monthly: 0 },
  last: { keepLast: 10, keepDays: 0, daily: 0, weekly: 0, monthly: 0 },
  everything: KEEP_EVERYTHING,
} satisfies Record<string, RetentionPolicy>

export const keepsEverything = (policy: RetentionPolicy): boolean =>
  policy.keepLast + policy.keepDays + policy.daily + policy.weekly + policy.monthly === 0

/**
 * Decides which backups can go. A backup stays when any rule wants it, so rules
 * only ever add protection. The newest backup and pinned ones always stay.
 */
export function selectExpired(
  items: RetentionItem[],
  policy: RetentionPolicy,
  timezone: string,
  now: number,
): string[] {
  if (keepsEverything(policy)) return []
  const newestFirst = [...items].sort((a, b) => b.createdAt - a.createdAt)
  const keep = new Set<string>()

  for (const item of newestFirst) if (item.pinned) keep.add(item.id)
  for (const item of newestFirst.slice(0, Math.max(1, policy.keepLast))) keep.add(item.id)
  if (policy.keepDays > 0) {
    const limit = now - policy.keepDays * 86_400_000
    for (const item of newestFirst) if (item.createdAt >= limit) keep.add(item.id)
  }
  keepNewestPer(newestFirst, policy.daily, (at) => dayKey(at, timezone), keep)
  keepNewestPer(newestFirst, policy.weekly, (at) => weekKey(at, timezone), keep)
  keepNewestPer(newestFirst, policy.monthly, (at) => dayKey(at, timezone).slice(0, 7), keep)

  return newestFirst.filter((item) => !keep.has(item.id)).map((item) => item.id)
}

function keepNewestPer(
  newestFirst: RetentionItem[],
  periods: number,
  periodOf: (at: number) => string,
  keep: Set<string>,
): void {
  const seen = new Set<string>()
  for (const item of newestFirst) {
    const period = periodOf(item.createdAt)
    if (seen.has(period)) continue
    if (seen.size >= periods) return
    seen.add(period)
    keep.add(item.id)
  }
}

/** The Monday that starts the week, which identifies it across a year change. */
function weekKey(at: number, timezone: string): string {
  const day = new Date(`${dayKey(at, timezone)}T00:00:00Z`)
  day.setUTCDate(day.getUTCDate() - ((day.getUTCDay() + 6) % 7))
  return day.toISOString().slice(0, 10)
}

export function describeRetention(policy: RetentionPolicy): string {
  if (keepsEverything(policy)) return 'Keeps every backup'
  const parts: string[] = []
  if (policy.keepLast > 0) parts.push(`the last ${policy.keepLast}`)
  if (policy.keepDays > 0) parts.push(`everything from the last ${plural(policy.keepDays, 'day')}`)
  if (policy.daily > 0) parts.push(`one a day for ${plural(policy.daily, 'day')}`)
  if (policy.weekly > 0) parts.push(`one a week for ${plural(policy.weekly, 'week')}`)
  if (policy.monthly > 0) parts.push(`one a month for ${plural(policy.monthly, 'month')}`)
  return `Keeps ${joinWords(parts)}`
}
