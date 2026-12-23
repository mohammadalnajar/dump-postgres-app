import assert from 'node:assert/strict'
import { test } from 'node:test'
import { dayKey } from '../../shared/format.ts'
import { KEEP_EVERYTHING, RETENTION_PRESETS, selectExpired } from '../../shared/retention.ts'
import type { RetentionPolicy } from '../../shared/schemas.ts'

const DAY = 86_400_000
const NOW = Date.parse('2026-12-23T12:00:00Z')
const at = (time: string, pinned = false) => ({ id: time, createdAt: Date.parse(time), pinned })

function kept(items: ReturnType<typeof at>[], policy: Partial<RetentionPolicy>, timezone = 'UTC'): string[] {
  const expired = new Set(selectExpired(items, { ...KEEP_EVERYTHING, ...policy }, timezone, NOW))
  return items.map((item) => item.id).filter((id) => !expired.has(id))
}

test('no rules means that nothing is ever deleted', () => {
  const items = [at('1999-01-01T00:00:00Z'), at('2026-12-01T00:00:00Z')]
  assert.equal(kept(items, {}).length, 2)
})

test('the newest backup and pinned ones stay, however old they are', () => {
  const items = [at('2020-01-01T00:00:00Z', true), at('2020-01-02T00:00:00Z'), at('2020-01-03T00:00:00Z')]
  assert.deepEqual(kept(items, { keepDays: 1 }), ['2020-01-01T00:00:00Z', '2020-01-03T00:00:00Z'])
})

test('a backup stays when any rule wants it', () => {
  const items = ['12-23', '12-22', '12-21', '12-10', '11-02', '11-01'].map((day) =>
    at(`2026-${day}T03:00:00Z`),
  )
  assert.deepEqual(
    kept(items, { keepLast: 1, keepDays: 2, monthly: 2 }).map((id) => id.slice(5, 10)),
    ['12-23', '12-22', '11-02'],
  )
})

test('the order of the list makes no difference', () => {
  const items = Array.from({ length: 40 }, (_, n) => at(new Date(NOW - n * 7 * 3_600_000).toISOString()))
  const policy = { keepLast: 2, daily: 4, weekly: 2 }
  const shuffled = [...items].sort((a, b) => (a.createdAt % 977) - (b.createdAt % 977))
  assert.deepEqual(kept(shuffled, policy).sort(), kept(items, policy).sort())
})

test('after a year of daily backups, the balanced rules reach back a year', () => {
  let items: ReturnType<typeof at>[] = []
  for (let day = 400; day >= 0; day--) {
    items.push(at(new Date(NOW - day * DAY).toISOString()))
    const expired = new Set(selectExpired(items, RETENTION_PRESETS.balanced, 'UTC', NOW - day * DAY))
    items = items.filter((item) => !expired.has(item.id))
  }
  const days = items.map((item) => item.id.slice(0, 10))
  const months = new Set(days.map((day) => day.slice(0, 7)))
  assert.equal(months.size, 12)
  assert.ok(months.has('2026-01'))
  assert.deepEqual(days.slice(-7), [
    '2026-12-17',
    '2026-12-18',
    '2026-12-19',
    '2026-12-20',
    '2026-12-21',
    '2026-12-22',
    '2026-12-23',
  ])
  // 7 days, 3 more Sundays and 11 more month ends. One of them can be both.
  assert.ok(items.length >= 20 && items.length <= 22, `${items.length} backups`)
})

test('when backups stop for a while, the old ones are not used up', () => {
  const items = ['2026-06-01', '2026-06-02', '2026-06-03'].map((day) => at(`${day}T03:00:00Z`))
  assert.equal(kept(items, { daily: 3 }).length, 3)
})

test('days begin at midnight in the time zone of the app', () => {
  const items = [at('2026-07-01T21:30:00Z'), at('2026-07-01T22:30:00Z')]
  assert.equal(kept(items, { daily: 5 }, 'UTC').length, 1)
  // In Amsterdam these are 23:30 and 00:30 on the next day.
  assert.equal(kept(items, { daily: 5 }, 'Europe/Amsterdam').length, 2)
})

test('days with 23 or 25 hours are still one day', () => {
  for (const start of ['2026-03-28T00:00:00Z', '2026-10-24T00:00:00Z']) {
    const items = Array.from({ length: 72 }, (_, hour) =>
      at(new Date(Date.parse(start) + hour * 3_600_000).toISOString()),
    )
    const days = new Set(items.map((item) => dayKey(item.createdAt, 'Europe/Amsterdam')))
    assert.equal(kept(items, { daily: 100 }, 'Europe/Amsterdam').length, days.size)
  }
})

test('weeks run from Monday to Sunday, also around New Year', () => {
  // Thursday 31 December and Friday 1 January are in the same week, Monday 4 January is not.
  const items = [at('2026-12-31T03:00:00Z'), at('2027-01-01T03:00:00Z'), at('2027-01-04T03:00:00Z')]
  assert.deepEqual(
    kept(items, { weekly: 5 }).map((id) => id.slice(0, 10)),
    ['2027-01-01', '2027-01-04'],
  )
})
