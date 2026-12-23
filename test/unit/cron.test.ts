import assert from 'node:assert/strict'
import { test } from 'node:test'
import { cronProblem, describeCron, fromCron, nextRuns, toCron } from '../../shared/cron.ts'
import { dayKey } from '../../shared/format.ts'

test('what the simple picker makes, it also reads back', () => {
  for (const cron of [
    '0 * * * *',
    '15 */6 * * *',
    '0 3 * * *',
    '30 22 * * 1',
    '5 4 * * 0,3,6',
    '0 3 1 * *',
    '59 23 28 * *',
  ]) {
    const simple = fromCron(cron)
    assert.notEqual(simple.frequency, 'custom', cron)
    assert.equal(toCron(simple), cron)
  }
})

test('anything else is left as it is', () => {
  for (const cron of [
    '0 3 29 * *',
    '0 3 * 1 *',
    '0 */5 * * *',
    '*/10 * * * *',
    '0 3,15 * * *',
    '0 3 1 * 1',
    'x',
  ]) {
    assert.equal(fromCron(cron).frequency, 'custom', cron)
    assert.equal(toCron(fromCron(cron)), cron)
  }
})

test('schedules in words', () => {
  const words = {
    '0 3 * * *': 'Every day at 03:00',
    '0 3 * * 1-7': 'Every day at 03:00',
    '0 * * * *': 'Every hour, on the hour',
    '15 */6 * * *': 'Every 6 hours, at 15 min past',
    '30 22 * * 1-5': 'Every weekday at 22:30',
    '30 22 * * 7': 'Every Sunday at 22:30',
    '5 4 * * 1,3,5': 'Every Monday, Wednesday and Friday at 04:05',
    '0 3 1 * *': 'On the 1st of every month at 03:00',
    '0 3 11 * *': 'On the 11th of every month at 03:00',
    '0 3 22 * *': 'On the 22nd of every month at 03:00',
  }
  for (const [cron, text] of Object.entries(words)) assert.equal(describeCron(cron), text)
})

test('says what is wrong with a schedule', () => {
  assert.equal(cronProblem('0 3 * * *', 'Europe/Amsterdam'), null)
  assert.match(cronProblem('0 3 * * *', 'Europe/Atlantis')!, /time zone "Europe\/Atlantis" is not known/)
  assert.match(cronProblem('0 3 30 2 *', 'UTC')!, /never runs/)
  for (const cron of ['', '0 3 * *', '0 25 * * *', '0 0 3 * * *', 'every day', '61 * * * *']) {
    assert.match(cronProblem(cron, 'UTC') ?? 'fine', /not a valid schedule/, cron)
  }
})

test('when the clock changes, a nightly backup still runs once a night', () => {
  // 02:30 does not exist on 29 March 2026 and happens twice on 25 October 2026.
  for (const start of ['2026-03-26T12:00:00Z', '2026-10-22T12:00:00Z']) {
    const runs = nextRuns('30 2 * * *', 'Europe/Amsterdam', 6, new Date(start))
    const days = runs.map((at) => dayKey(at, 'Europe/Amsterdam'))
    assert.equal(new Set(days).size, 6, days.join(' '))
    const first = Date.parse(start)
    assert.ok(runs.at(-1)! < first + 6 * 86_400_000 + 3_600_000, 'no night is left out')
  }
})
