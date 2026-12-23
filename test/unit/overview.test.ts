import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { BackupRow } from '../../server/data/backups.ts'
import type { ScheduleRow } from '../../server/data/schedules.ts'
import { healthOf, type Track, toDays } from '../../server/overview.ts'
import { DEFAULT_DUMP_OPTIONS, hasAllOf } from '../../shared/options.ts'
import type { DumpOptions } from '../../shared/schemas.ts'
import type { Run } from '../../shared/types.ts'

const NOW = Date.parse('2026-12-23T12:00:00Z')
const HOUR = 3_600_000

const schedule = (more: Partial<ScheduleRow> = {}) =>
  ({ name: 'Nightly', enabled: 1, next_run_at: NOW + HOUR, ...more }) as ScheduleRow
const run = (status: Run['status'], message?: string) =>
  ({ status, summary: 'Its copy is late.', error: message ? { code: 'x', message } : null }) as Run
const backup = (options: Partial<DumpOptions> | null = {}, more: Partial<BackupRow> = {}) =>
  ({
    local: 1,
    offsite_key: null,
    verification: 'restorable',
    contents: JSON.stringify({ options: options && { ...DEFAULT_DUMP_OPTIONS, ...options } }),
    ...more,
  }) as BackupRow
const track = (made: BackupRow | undefined, last: Run | null, name?: string): Track => ({
  name,
  backup: made,
  run: last,
})
const good = track(backup(), run('succeeded'))
const health = (newest: Track, ofSchedules: Track[] = [], schedules = [schedule()]) =>
  healthOf(schedules, newest, ofSchedules, NOW)

test('a database is only protected when its newest backup is good and more will follow', () => {
  assert.equal(health(good).state, 'protected')
  assert.equal(health(track(backup({}, { verification: 'intact' }), run('succeeded'))).state, 'protected')

  assert.equal(health(track(undefined, null), [], []).state, 'unprotected')
  assert.match(health(track(undefined, null)).reason, /has not run yet/)
  assert.match(health(track(undefined, run('succeeded'))).reason, /no backup left/)
  assert.deepEqual(health(track(undefined, run('failed', 'No room.'))), {
    state: 'failing',
    reason: 'The last backup failed. No room.',
  })
  assert.match(health(good, [], []).reason, /No schedule is switched on/)
  assert.equal(health(good, [], [schedule({ enabled: 0 })]).state, 'attention')
  assert.match(health(good, [], [schedule({ next_run_at: NOW - 2 * HOUR })]).reason, /should have started/)
  assert.deepEqual(health(track(backup(), run('warning'))), {
    state: 'attention',
    reason: 'Its copy is late.',
  })
  assert.equal(health(track(backup({}, { verification: 'unverified' }), run('succeeded'))).state, 'attention')
  assert.equal(health(track(backup({}, { verification: 'failed' }), run('succeeded'))).state, 'failing')
  assert.equal(health(track(backup({}, { local: 0 }), run('succeeded'))).state, 'failing')
  assert.equal(health(track(backup({}, { local: 0, offsite_key: 'a' }), run('succeeded'))).state, 'protected')
})

test('one schedule that works does not hide another one that fails', () => {
  const structure = track(backup({ contents: 'schema' }), run('succeeded'), 'Structure')
  const failed = track(backup(), run('failed', 'The password is wrong.'), 'Nightly')
  assert.deepEqual(health(structure, [structure, failed]), {
    state: 'failing',
    reason: 'The last backup of “Nightly” failed. The password is wrong.',
  })
  const damaged = track(backup({}, { verification: 'failed' }), run('succeeded'), 'Nightly')
  assert.match(health(structure, [structure, damaged]).reason, /newest backup of “Nightly” is damaged/)
  const gone = track(backup({}, { local: 0 }), run('succeeded'), 'Nightly')
  assert.match(health(structure, [structure, gone]).reason, /backup of “Nightly” has disappeared/)
  const late = track(backup(), run('warning'), 'Nightly')
  assert.deepEqual(health(structure, [structure, late]), { state: 'attention', reason: 'Its copy is late.' })
  assert.equal(health(structure, [structure, { ...good, name: 'Nightly' }]).state, 'protected')
  // Another schedule made the same backup later. The data is safe, but something is still wrong.
  const hourly = { ...good, name: 'Hourly' }
  assert.deepEqual(health(good, [hourly, { ...failed, covered: true }]), {
    state: 'attention',
    reason: 'The last backup of “Nightly” failed. The password is wrong.',
  })
  assert.equal(health(good, [{ ...failed, covered: true }, damaged]).state, 'failing', 'the worst one counts')
})

test('a database is not protected by backups that lack the rows or the tables', () => {
  const structure = track(backup({ contents: 'schema' }), run('succeeded'), 'Structure')
  const rows = track(backup({ contents: 'data' }), run('succeeded'), 'Rows')
  assert.equal(health(structure, [structure]).state, 'attention')
  assert.match(health(structure, [structure]).reason, /no rows/)
  assert.match(health(rows, [rows]).reason, /only rows/)
  assert.equal(health(rows, [rows, structure]).state, 'protected', 'together they have everything')
  // Nobody knows what version 1 was asked for. Its files were always complete unless somebody chose otherwise.
  assert.equal(health(track(backup(null), run('succeeded'))).state, 'protected')
})

test('a backup makes a failed one good when it has at least as much in it', () => {
  const has = (made: Partial<DumpOptions>, wanted: Partial<DumpOptions>) =>
    hasAllOf({ ...DEFAULT_DUMP_OPTIONS, ...made }, { ...DEFAULT_DUMP_OPTIONS, ...wanted })
  assert.ok(has({}, {}))
  assert.ok(has({}, { contents: 'schema' }))
  assert.ok(has({}, { includeSchemas: ['sales'], excludeTableData: ['sales.log'], ownership: false }))
  assert.ok(has({ format: 'plain' }, { format: 'custom' }), 'how it is written does not matter')
  assert.ok(has({ includeSchemas: ['a', 'b'] }, { includeSchemas: ['b'] }))
  assert.ok(has({ excludeTableData: ['a.log'] }, { excludeTableData: ['a.log', 'a.cache'] }))
  assert.ok(!has({ contents: 'schema' }, {}))
  assert.ok(!has({ contents: 'data' }, { contents: 'schema' }))
  assert.ok(!has({ includeSchemas: ['a'] }, {}))
  assert.ok(!has({ includeSchemas: ['a'] }, { includeSchemas: ['a', 'b'] }))
  assert.ok(!has({ excludeSchemas: ['a'] }, {}))
  assert.ok(!has({ excludeTableData: ['a.log'] }, {}))
  assert.ok(!has({ ownership: false }, {}))
})

test('a day in the strip is only good when every schedule ended well', () => {
  const at = (time: string) => Date.parse(`2026-12-${time}:00Z`)
  const made = (time: string, status: 'succeeded' | 'warning' | 'failed', schedule_id: string | null) => ({
    database_id: 'db',
    schedule_id,
    status,
    created_at: at(time),
  })
  const days = toDays(
    [
      made('18T03:00', 'failed', 'nightly'),
      made('18T03:10', 'succeeded', 'nightly'),
      made('19T03:00', 'failed', 'nightly'),
      made('19T04:00', 'succeeded', 'hourly'),
      made('20T03:00', 'failed', 'nightly'),
      made('20T09:00', 'succeeded', null),
      made('21T03:00', 'warning', 'nightly'),
      made('21T04:00', 'succeeded', 'hourly'),
      made('22T03:00', 'failed', 'nightly'),
      made('23T03:00', 'succeeded', 'nightly'),
      made('23T09:00', 'failed', null),
    ],
    'UTC',
    NOW,
  )
  assert.equal(days.length, 30)
  assert.deepEqual(days.slice(-7), [
    { date: '2026-12-17', state: 'none', good: 0, warned: 0, failed: 0 },
    // A second try, or somebody who did it by hand, makes it good again.
    { date: '2026-12-18', state: 'good', good: 1, warned: 0, failed: 1 },
    { date: '2026-12-19', state: 'warning', good: 1, warned: 0, failed: 1 },
    { date: '2026-12-20', state: 'good', good: 1, warned: 0, failed: 1 },
    { date: '2026-12-21', state: 'warning', good: 2, warned: 1, failed: 0 },
    { date: '2026-12-22', state: 'failed', good: 0, warned: 0, failed: 1 },
    { date: '2026-12-23', state: 'good', good: 1, warned: 0, failed: 1 },
  ])
})
