import assert from 'node:assert/strict'
import { existsSync, readdirSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { DEFAULT_DUMP_OPTIONS } from '../../shared/options.ts'
import { KEEP_EVERYTHING } from '../../shared/retention.ts'
import type { DumpOptions } from '../../shared/schemas.ts'
import type { Backup, Health, Run, Schedule } from '../../shared/types.ts'
import { type Client, items, startTestApp, type TestApp } from '../helpers/app.ts'
import { startPostgres, type TestPostgres } from '../helpers/postgres.ts'
import { startMailReceiver, startWebReceiver } from '../helpers/receivers.ts'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

let pg: TestPostgres
let app: TestApp
let client: Client
let web: Awaited<ReturnType<typeof startWebReceiver>>
let mail: Awaited<ReturnType<typeof startMailReceiver>>

before(async () => {
  pg = await startPostgres()
  web = await startWebReceiver()
  mail = await startMailReceiver()
  await pg.createDatabase('small', 'CREATE TABLE t (i int); INSERT INTO t SELECT generate_series(1, 10);')
  await pg.sql('GRANT pg_read_all_data TO app;')
  app = await startTestApp({ toolbox: pg.toolbox })
  client = await app.signedIn()
  await client.put('/api/settings/notifications', {
    email: { enabled: false, host: '', port: 587, security: 'starttls', username: '', from: '', to: [] },
    webhook: { enabled: true, url: `${web.url}/hook`, style: 'json' },
    onSuccess: false,
  })
})
after(async () => {
  await app?.stop()
  await pg?.stop()
  web?.stop()
  mail?.stop()
})

const addDatabase = async (name: string, more = {}): Promise<string> => {
  const { host, port, dbname, username, password } = pg.target('small', 'app')
  const answer = await client.post('/api/databases', {
    ...{ name, host, port, dbname, username, password, sslMode: 'prefer' },
    ...more,
  })
  assert.equal(answer.status, 201, JSON.stringify(answer.body))
  return answer.body.id
}
const addSchedule = async (databaseId: string, more = {}): Promise<Schedule> => {
  const answer = await client.post<Schedule>('/api/schedules', {
    databaseId,
    name: 'Nightly',
    cron: '0 3 * * *',
    timezone: 'UTC',
    enabled: true,
    options: DEFAULT_DUMP_OPTIONS,
    retention: KEEP_EVERYTHING,
    testRestore: false,
    offsite: false,
    heartbeatUrl: null,
    ...more,
  })
  assert.equal(answer.status, 201, JSON.stringify(answer.body))
  return answer.body
}
const schedule = (id: string) => app.services.schedules.require(id)
/** Lets the clock of the scheduler jump, and waits for the backups that start because of it. */
const tick = async (at: number) => {
  app.scheduler.tick(at)
  await app.runner.idle()
}
const runsOf = (id: string) => items<Run>(client.get(`/api/runs?schedule=${id}`))
const messages = async () => {
  await sleep(60)
  return web.calls.splice(0).filter((call) => call.path === '/hook')
}

test('a schedule runs when it is due, and once when it was missed', async () => {
  const { id, nextRunAt } = await addSchedule(await addDatabase('On time'))
  await tick(nextRunAt! - 1000)
  assert.equal((await runsOf(id)).length, 0)
  await tick(nextRunAt!)
  assert.deepEqual(
    (await runsOf(id)).map((run) => [run.trigger, run.status]),
    [['schedule', 'succeeded']],
  )
  assert.equal(schedule(id).next_run_at, nextRunAt! + DAY)
  await tick(nextRunAt! + 5000)
  assert.equal((await runsOf(id)).length, 1)

  // The server was off for three days: one backup now, not three.
  await tick(nextRunAt! + 3 * DAY + 2 * HOUR)
  const runs = await runsOf(id)
  assert.deepEqual([runs.length, runs[0]!.trigger], [2, 'catch-up'])
  assert.equal(schedule(id).next_run_at, nextRunAt! + 4 * DAY)
  assert.equal((await messages()).length, 0)
})

test('it tries again twice before it sends one message, and tells when all is well again', async () => {
  const databaseId = await addDatabase('Unreachable', { port: 1 })
  const { id, nextRunAt } = await addSchedule(databaseId, { heartbeatUrl: `${web.url}/alive` })
  await tick(nextRunAt!)
  assert.equal(schedule(id).attempt, 1)
  const wait = schedule(id).retry_at! - Date.now()
  assert.ok(wait > MINUTE && wait <= 2 * MINUTE, `${wait}`)
  await tick(schedule(id).retry_at!)
  assert.equal(schedule(id).attempt, 2)
  assert.equal((await messages()).length, 0)
  await tick(schedule(id).retry_at!)
  assert.equal(schedule(id).retry_at, null)
  const runs = await runsOf(id)
  assert.deepEqual(
    runs.map((run) => run.trigger),
    ['retry', 'retry', 'schedule'],
  )
  assert.equal(runs[0]!.error?.code, 'refused')

  const [failed, ...others] = await messages()
  assert.equal(others.length, 0)
  assert.equal(failed!.body.event, 'backup.failed')
  assert.match(failed!.body.text, /Nothing accepts connections at .*:1\./)
  assert.match(failed!.body.text, /tried 3 times/)
  assert.equal(failed!.body.url, `${app.url}/activity/${runs[0]!.id}`)

  // The same problem in the next hours is no news.
  for (let round = 0; round < 3; round++) await tick(schedule(id).retry_at ?? schedule(id).next_run_at!)
  assert.equal((await messages()).length, 0)

  const { host, port, dbname, username, password } = pg.target('small', 'app')
  const fixed = { name: 'Unreachable', host, port, dbname, username, password, sslMode: 'prefer' }
  assert.equal((await client.put(`/api/databases/${databaseId}`, fixed)).status, 200)
  await tick(schedule(id).next_run_at!)
  await sleep(60)
  const calls = web.calls.splice(0)
  assert.deepEqual(calls.map((call) => call.body?.event ?? call.path).sort(), ['/alive', 'backup.recovered'])
})

test('the overview looks at every schedule, and at what is in the backups', async () => {
  const id = await addDatabase('Several plans')
  const health = async () => (await client.get(`/api/databases/${id}`)).body.health as Health
  const run = async (plan: Schedule) => client.finished(await client.post(`/api/schedules/${plan.id}/run`))
  const byHand = async (options: DumpOptions) =>
    client.finished(
      await client.post(`/api/databases/${id}/backup`, { options, testRestore: false, offsite: false }),
    )
  const structure = await addSchedule(id, {
    name: 'Structure',
    options: { ...DEFAULT_DUMP_OPTIONS, contents: 'schema' },
  })
  const nightly = await addSchedule(id)
  assert.match((await health()).reason, /has not run yet/)

  assert.equal((await run(structure)).status, 'succeeded')
  assert.equal((await health()).state, 'attention')
  assert.match((await health()).reason, /no rows/)
  await run(nightly)
  assert.equal((await health()).state, 'protected')

  // From now on the nightly backup asks for something that is gone.
  const options = { ...DEFAULT_DUMP_OPTIONS, includeSchemas: ['gone'] }
  assert.equal((await client.put(`/api/schedules/${nightly.id}`, { ...nightly, options })).status, 200)
  assert.equal((await run(nightly)).status, 'failed')
  await run(structure)
  assert.equal((await health()).state, 'failing', 'the newest backup is good, but it has no rows')
  assert.match((await health()).reason, /The last backup of “Nightly” failed/)

  const hourly = await addSchedule(id, { name: 'Hourly', cron: '0 * * * *' })
  await run(hourly)
  assert.equal((await health()).state, 'attention', 'the data is safe, but “Nightly” still fails')
  assert.match((await health()).reason, /The last backup of “Nightly” failed/)
  await byHand({ ...DEFAULT_DUMP_OPTIONS, contents: 'schema' })
  assert.equal((await health()).state, 'attention')
  await byHand(DEFAULT_DUMP_OPTIONS)
  assert.equal((await health()).state, 'protected')
  await messages()
})

test('an error that cannot pass by itself is reported at once', async () => {
  const { id, nextRunAt } = await addSchedule(await addDatabase('Wrong password', { password: 'nope' }))
  await tick(nextRunAt!)
  assert.equal(schedule(id).retry_at, null)
  const [sent] = await messages()
  assert.match(sent!.body.text, /The password for “app” is not correct/)
  assert.equal((await client.get(`/api/databases/${schedule(id).database_id}`)).body.health.state, 'failing')
})

test('a backup that somebody starts by hand sends messages too', async () => {
  const notifications = (await client.get('/api/settings')).body.notifications
  const onSuccess = async (on: boolean) => {
    const { hasPassword, ...email } = notifications.email
    const form = { email, webhook: { enabled: true, style: 'json' }, onSuccess: on }
    assert.equal((await client.put('/api/settings/notifications', form)).status, 200)
  }
  const start = (id: string, options = DEFAULT_DUMP_OPTIONS) =>
    client.post<Run>(`/api/databases/${id}/backup`, { options, testRestore: false, offsite: false })
  const good = await addDatabase('By hand')

  await client.finished(await start(good))
  assert.equal((await messages()).length, 0, 'a good backup is no news unless you ask for it')
  await onSuccess(true)
  const { id } = await client.finished(await start(good))
  const [done, ...others] = await messages()
  assert.equal(others.length, 0)
  assert.equal(done!.body.event, 'backup.succeeded')
  assert.equal(done!.body.title, 'Backup of By hand finished')
  assert.match(done!.body.text, /^Started by \S+: /)
  assert.equal(done!.body.schedule, null)
  assert.equal(done!.body.url, `${app.url}/activity/${id}`)
  await onSuccess(false)

  // Nobody tries again by itself, so every failure is news. The one who stops a backup knows it already.
  const bad = await addDatabase('By hand, unreachable', { port: 1 })
  for (let round = 0; round < 2; round++) await client.finished(await start(bad))
  const failures = await messages()
  assert.deepEqual(
    failures.map((call) => call.body.event),
    ['backup.failed', 'backup.failed'],
  )
  assert.match(failures[0]!.body.text, /^Started by \S+: Nothing accepts connections at/)
  assert.doesNotMatch(failures[0]!.body.text, /tried/)

  await pg.sql('SET ROLE app; CREATE TABLE public.held (i int);', 'small')
  const lock = pg.sql('BEGIN; LOCK TABLE public.held; SELECT pg_sleep(1); COMMIT;', 'small')
  await sleep(200)
  const stopped = await start(good)
  await client.post(`/api/runs/${stopped.body.id}/cancel`)
  assert.equal((await client.finished(stopped)).status, 'cancelled')
  assert.equal((await messages()).length, 0)
  await lock
  await pg.sql('DROP TABLE public.held;', 'small')
})

test('clean-up only touches backups of its own schedule and never the ones that are kept', async () => {
  const databaseId = await addDatabase('Tidy')
  const retention = { ...KEEP_EVERYTHING, keepLast: 2 }
  const { id, nextRunAt } = await addSchedule(databaseId, { retention })
  const other = await addSchedule(databaseId, { name: 'Nightly 2', cron: '0 5 * * *' })
  await client.finished(
    await client.post(`/api/databases/${databaseId}/backup`, {
      options: DEFAULT_DUMP_OPTIONS,
      testRestore: false,
      offsite: false,
    }),
  )
  const backups = () => items<Backup>(client.get(`/api/backups?database=${databaseId}`))
  const own = async () => (await backups()).filter((backup) => backup.scheduleId === id)
  await tick(nextRunAt!)
  await client.patch(`/api/backups/${(await own())[0]!.id}`, { pinned: true, note: 'Before the move' })
  await tick(other.nextRunAt!)
  for (let day = 1; day <= 4; day++) await tick(nextRunAt! + day * DAY)

  const kept = await own()
  assert.equal(kept.length, 3)
  assert.deepEqual(
    kept.map((backup) => backup.pinned),
    [false, false, true],
  )
  const all = await backups()
  assert.ok(
    all.some((backup) => backup.scheduleId === null),
    'the manual backup is still there',
  )
  assert.ok(all.filter((backup) => backup.scheduleId === other.id).length >= 1)
  const files = readdirSync(join(app.dir, 'backups', 'tidy'))
  assert.equal(files.length, all.length * 2, 'one file and one description for every backup in the list')
  assert.ok(all.every((backup) => existsSync(join(app.dir, 'backups', backup.path))))
})

test('a backup that is suddenly much smaller does not push out the good ones', async () => {
  const target = await pg.createDatabase(
    'shrinks',
    'CREATE TABLE t (v text); INSERT INTO t SELECT md5(random()::text) FROM generate_series(1, 20000);',
  )
  const databaseId = await addDatabase('Shrinks', { dbname: target.dbname })
  const { id, nextRunAt } = await addSchedule(databaseId, { retention: { ...KEEP_EVERYTHING, keepLast: 1 } })
  for (const day of [0, 1]) await tick(nextRunAt! + day * DAY)
  assert.equal((await items(client.get(`/api/backups?database=${databaseId}`))).length, 1)
  await client.put(`/api/schedules/${id}`, {
    ...schedulePart(await firstSchedule(databaseId)),
    retention: KEEP_EVERYTHING,
  })
  for (const day of [2, 3]) await tick(nextRunAt! + day * DAY)
  await client.put(`/api/schedules/${id}`, {
    ...schedulePart(await firstSchedule(databaseId)),
    retention: { ...KEEP_EVERYTHING, keepLast: 1 },
  })
  await pg.sql('TRUNCATE public.t;', 'shrinks')
  await messages()
  await tick(nextRunAt! + 4 * DAY)
  const [run] = await runsOf(id)
  assert.equal(run!.status, 'warning')
  assert.match(run!.summary!, /only .* while the ones before it were about/)
  assert.equal((await items(client.get(`/api/backups?database=${databaseId}`))).length, 4)
  assert.equal((await messages())[0]!.body.event, 'backup.warning')
})

const firstSchedule = async (databaseId: string) =>
  (await client.get<Schedule[]>(`/api/schedules?database=${databaseId}`)).body[0]!
const schedulePart = ({
  databaseId,
  name,
  cron,
  timezone,
  enabled,
  options,
  testRestore,
  offsite,
  heartbeatUrl,
}: Schedule) => ({
  ...{ databaseId, name, cron, timezone, enabled, options, testRestore, offsite, heartbeatUrl },
})

test('messages arrive by e-mail, with a link', async () => {
  const email = {
    enabled: true,
    host: '127.0.0.1',
    port: mail.port,
    security: 'none',
    username: '',
    from: 'Backups <backup@example.com>',
    to: ['a@example.com', 'b@example.com'],
  }
  const webhook = { enabled: false, style: 'json' }
  const form = { email, webhook, onSuccess: true }
  assert.equal((await client.post('/api/settings/notifications/test', form)).status, 200)
  assert.equal(mail.mails.length, 1)
  assert.deepEqual(mail.mails[0]!.to, ['<a@example.com>', '<b@example.com>'])
  assert.match(mail.mails[0]!.text, /Subject: \[Postgres Backup\] Test message/)
  await client.put('/api/settings/notifications', form)
  const { nextRunAt } = await addSchedule(await addDatabase('By mail'))
  await tick(nextRunAt!)
  for (let wait = 0; mail.mails.length < 2 && wait < 40; wait++) await sleep(50)
  assert.match(mail.mails[1]!.text, /Subject: \[Postgres Backup\] Backup of By mail finished/)
  assert.ok(mail.mails[1]!.text.replaceAll('=\r\n', '').includes(`${app.url}/activity/run_`))

  // A mail server that does not answer never disturbs a backup, but the overview says it.
  const refused = await client.post('/api/settings/notifications/test', {
    ...form,
    email: { ...email, port: 1 },
  })
  assert.equal(refused.status, 502)
  assert.match(refused.body.error.message, /no connection to the mail server/)
})

test('a backup that a restart cut off is made again', async () => {
  const databaseId = await addDatabase('Restarted')
  const { id, nextRunAt } = await addSchedule(databaseId)
  await pg.sql('SET ROLE app; CREATE TABLE public.held (i int);', 'small')
  const lock = pg.sql('BEGIN; LOCK TABLE public.held; SELECT pg_sleep(2); COMMIT;', 'small')
  await sleep(200)
  app.scheduler.tick(nextRunAt!)
  await sleep(500)
  app = await app.restart()
  client = await app.signedIn()
  await app.runner.idle()
  const [cut] = await runsOf(id)
  assert.equal(cut!.status, 'failed')
  assert.equal(cut!.error?.code, 'interrupted')
  assert.ok(cut!.steps.every((step) => step.status !== 'running' && step.status !== 'pending'))
  assert.deepEqual(readdirSync(join(app.dir, 'backups', 'restarted')), [])
  await lock
  await tick(schedule(id).retry_at!)
  assert.deepEqual(
    (await runsOf(id)).map((run) => run.status),
    ['succeeded', 'failed'],
  )
  await pg.sql('DROP TABLE public.held;', 'small')
})

test('files that disappear are noticed, and an empty folder is not mistaken for that', async () => {
  const all = await items<Backup>(client.get('/api/backups?limit=200'))
  const gone = all[0]!
  rmSync(join(app.dir, 'backups', gone.path))
  assert.equal((await client.get(`/api/backups/${gone.id}/download`)).status, 410)
  app = await app.restart()
  client = await app.signedIn()
  assert.equal((await client.get(`/api/backups/${gone.id}`)).body.local, false)
  assert.equal((await client.get(`/api/backups/${all[1]!.id}`)).body.local, true)

  const folder = join(app.dir, 'backups')
  renameSync(folder, `${folder}-away`)
  app = await app.restart()
  client = await app.signedIn()
  assert.equal((await client.get(`/api/backups/${all[1]!.id}`)).body.local, true)
  assert.match((await client.get('/api/overview')).body.problems.join(), /The backup folder is empty/)
  rmSync(folder, { recursive: true })
  renameSync(`${folder}-away`, folder)

  // Without its key the app does not start with the old data, and says what to do.
  const key = join(app.dir, 'data', 'secret.key')
  rmSync(key)
  await assert.rejects(app.restart(), /secret\.key is gone.* start again with an empty one/)
  assert.equal(existsSync(key), false)

  // A new installation finds the files again, with their names and contents.
  rmSync(join(app.dir, 'data'), { recursive: true, force: true })
  app = await startTestApp({ toolbox: pg.toolbox, dir: app.dir })
  client = await app.signedIn()
  const found = await items<Backup>(client.get('/api/backups?limit=200'))
  assert.equal(found.length, all.length - 1)
  assert.equal(found.find((backup) => backup.id === all[1]!.id)?.databaseName, all[1]!.databaseName)
})

test('pages of a long list neither skip nor repeat backups of the same moment', async () => {
  const at = Date.now()
  app.services.db.run('UPDATE backups SET created_at = ?', at)
  const total = app.services.backups.totals().count
  const seen: string[] = []
  let before = ''
  do {
    const { body } = await client.get(`/api/backups?limit=3&before=${encodeURIComponent(before)}`)
    seen.push(...body.items.map((backup: Backup) => backup.id))
    before = body.next ?? ''
  } while (before)
  assert.equal(seen.length, total)
  assert.equal(new Set(seen).size, total)
})
