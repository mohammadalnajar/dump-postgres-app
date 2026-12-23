import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { after, before, beforeEach, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import {
  findNewFiles,
  noticeReturnedFile,
  readManifest,
  removeUnfinishedFiles,
} from '../../server/data/find-files.ts'
import { startApp } from '../../server/main.ts'
import { noticeMissingCopies } from '../../server/offsite/find.ts'
import { checkArchive } from '../../server/pg/archive.ts'
import type { StoredOffsite } from '../../server/settings.ts'
import { DEFAULT_DUMP_OPTIONS } from '../../shared/options.ts'
import type { Backup, FoundOffsite, Run } from '../../shared/types.ts'
import { type Client, items, startTestApp, type TestApp } from '../helpers/app.ts'
import { startPostgres, type TestPostgres } from '../helpers/postgres.ts'
import { startStorage } from '../helpers/receivers.ts'

/** Things that go wrong around a backup, and must not cost a backup. */

let pg: TestPostgres
let app: TestApp
let client: Client
let store: Awaited<ReturnType<typeof startStorage>>

before(async () => {
  pg = await startPostgres()
  store = await startStorage()
  await pg.createDatabase('small', 'CREATE TABLE t (i int); INSERT INTO t SELECT generate_series(1, 90000);')
  await pg.sql('GRANT pg_read_all_data TO app;')
  app = await startTestApp({ toolbox: pg.toolbox })
  client = await app.signedIn()
})
beforeEach(() => switchOffsite(false))
after(async () => {
  await app?.stop()
  await pg?.stop()
  store?.stop()
})

const switchOffsite = (enabled: boolean, more: Partial<StoredOffsite> = {}) =>
  app.services.settings.set('offsite', {
    ...app.services.settings.get('offsite'),
    ...{ enabled, endpoint: store.url, region: 'auto', bucket: 'box', prefix: '' },
    ...{ accessKeyId: 'key', secretAccessKey: 'secret', mirrorDeletes: true },
    ...more,
  })

const addDatabase = async (name: string): Promise<string> => {
  const { host, port, dbname, username, password } = pg.target('small', 'app')
  const answer = await client.post('/api/databases', {
    ...{ name, host, port, dbname, username, password, sslMode: 'prefer' },
  })
  assert.equal(answer.status, 201, JSON.stringify(answer.body))
  return answer.body.id
}
const backUp = (databaseId: string, more = {}) =>
  client.post<Run>(`/api/databases/${databaseId}/backup`, {
    ...{ options: DEFAULT_DUMP_OPTIONS, testRestore: false, offsite: false },
    ...more,
  })
const makeBackup = async (databaseId: string, more = {}): Promise<Backup> => {
  const run = await client.finished(await backUp(databaseId, more))
  assert.equal(run.status, 'succeeded', run.log)
  return (await client.get<Backup>(`/api/backups/${run.backupId}`)).body
}
const fileOf = (backup: Backup) => join(app.dir, 'backups', backup.path)
const again = async (backup: Backup) => (await client.get<Backup>(`/api/backups/${backup.id}`)).body

test('databases with almost the same name can be backed up in the same second', async () => {
  const ids = [await addDatabase('Shop'), await addDatabase('Shop!')]
  // Both have to begin early in one second, or they would get different names anyway.
  await sleep(1000 - (Date.now() % 1000))
  const runs = await Promise.all((await Promise.all(ids.map((id) => backUp(id)))).map(client.finished))
  assert.deepEqual(
    runs.map((run) => run.status),
    ['succeeded', 'succeeded'],
    runs.map((run) => run.log).join('\n'),
  )
  const files = readdirSync(join(app.dir, 'backups', 'shop')).filter((name) => !name.endsWith('.json'))
  assert.equal(files.length, 2)
})

test('a folder without the right permissions does not stop the app', async () => {
  const locked = join(app.dir, 'backups', 'lost+found')
  mkdirSync(locked, { mode: 0o000 })
  const readOnly = join(app.dir, 'backups', 'read-only')
  mkdirSync(readOnly)
  writeFileSync(join(readOnly, 'half.dump.partial'), '')
  chmodSync(readOnly, 0o555)
  const [known] = app.services.backups.withLocalFile()
  const hidden = { ...known!, local: 0, path: 'lost+found/hidden.dump' }
  // Root may read everything, so then somebody else has to look.
  const isRoot = process.geteuid!() === 0
  if (isRoot) for (const dir of [app.dir, join(app.dir, 'backups')]) chmodSync(dir, 0o755)
  if (isRoot) process.seteuid!(65534)
  try {
    assert.deepEqual(findNewFiles(app.services.backups, []), [])
    assert.equal(noticeReturnedFile(app.services.backups, hidden), hidden)
    removeUnfinishedFiles(app.services.backups.dir)
  } finally {
    if (isRoot) process.seteuid!(0)
    chmodSync(locked, 0o700)
    chmodSync(readOnly, 0o700)
  }
})

test('a file that comes back can be used again', async () => {
  const backup = await makeBackup(await addDatabase('Comes back'))
  const file = fileOf(backup)
  renameSync(file, `${file}-away`)
  app = await app.restart()
  client = await app.signedIn()
  assert.equal((await again(backup)).local, false)
  renameSync(`${file}-away`, file)
  assert.equal((await again(backup)).local, true)
  assert.equal((await client.get(`/api/backups/${backup.id}/download`)).status, 200)

  // Another file in its place is not trusted.
  renameSync(file, `${file}-away`)
  app = await app.restart()
  client = await app.signedIn()
  writeFileSync(file, 'something else')
  app = await app.restart()
  client = await app.signedIn()
  const other = await again(backup)
  assert.deepEqual([other.local, other.verification], [true, 'failed'])
})

test('a file that cannot be reached is not called damaged', async () => {
  const backup = await makeBackup(await addDatabase('Out of reach'), { testRestore: true })
  assert.equal(backup.verification, 'restorable')
  renameSync(fileOf(backup), `${fileOf(backup)}-away`)
  const run = await client.finished(
    await client.post(`/api/backups/${backup.id}/verify`, { testRestore: false }),
  )
  assert.equal(run.status, 'failed')
  assert.doesNotMatch(run.error!.message, /damaged/)
  assert.equal((await again(backup)).verification, 'restorable')

  // One that is really broken still is.
  writeFileSync(fileOf(backup), readFileSync(`${fileOf(backup)}-away`).subarray(0, 40_000))
  await client.finished(await client.post(`/api/backups/${backup.id}/verify`, { testRestore: false }))
  assert.equal((await again(backup)).verification, 'failed')
})

test('a pg_restore that the system stops says nothing about the file', async () => {
  const backup = await makeBackup(await addDatabase('Stopped'))
  const source = {
    path: fileOf(backup),
    format: 'custom' as const,
    compression: 'gzip' as const,
    encrypted: false,
    identity: null,
  }
  /** Kills it while it waits for the first part of the file, as the system does when memory runs out. */
  let killed = false
  const onProgress = () => {
    if (killed) return
    const list = spawnSync('ps', ['-A', '-o', 'pid=,ppid=,args='], { encoding: 'utf8' }).stdout.split('\n')
    const [pid] = list
      .map((line) => line.trim().split(/\s+/))
      .find(([, parent, program]) => Number(parent) === process.pid && program?.endsWith('pg_restore'))!
    process.kill(Number(pid), 'SIGKILL')
    killed = true
  }
  const { newest } = app.services.toolbox
  await assert.rejects(checkArchive(source, newest, null, { onProgress }), { code: 'stopped' })
})

test('damage is recognised in every kind of file, wherever it is', async () => {
  const id = await addDatabase('Damage')
  const kinds = [
    { format: 'custom' },
    { format: 'plain', compression: 'gzip' },
    { format: 'plain', compression: 'none' },
  ]
  for (const kind of kinds) {
    const backup = await makeBackup(id, { options: { ...DEFAULT_DUMP_OPTIONS, ...kind } })
    const good = readFileSync(fileOf(backup))
    for (const at of [0, 0.001, 0.1, 0.5, 0.99]) {
      const start = Math.floor(good.length * at)
      const overwritten = Buffer.from(good).fill(0x5a, start, Math.min(start + 2000, good.length))
      for (const bytes of [good.subarray(0, start), overwritten]) {
        writeFileSync(fileOf(backup), bytes)
        const run = await client.finished(
          await client.post(`/api/backups/${backup.id}/verify`, { testRestore: false }),
        )
        const where = `${JSON.stringify(kind)} at ${at}, ${bytes.length} bytes: ${run.error?.message}`
        assert.match(run.error?.message ?? '', /damaged|checksum|incomplete/, where)
        assert.equal((await again(backup)).verification, 'failed', where)
      }
    }
  }
})

test('a test that cannot be done does not undo an earlier one', async () => {
  const id = await addDatabase('Tested before')
  const backup = await makeBackup(id, { testRestore: true })
  // No disk has room to restore a database of this size.
  app.services.databases.remember(id, '16.0', 5e15)
  const run = await client.finished(
    await client.post(`/api/backups/${backup.id}/verify`, { testRestore: true }),
  )
  assert.equal(run.status, 'warning', JSON.stringify(run))
  assert.doesNotMatch(run.summary!, /restored completely/)
  assert.equal((await again(backup)).verification, 'restorable')
})

test('removing a database with its backups happens completely or not at all', async () => {
  const id = await addDatabase('All or nothing')
  const made = [await makeBackup(id), await makeBackup(id), await makeBackup(id)]
  app.services.backups.update(made[0]!.id, { offsite_key: 'x', offsite_at: 1 })
  const answer = await client.delete(`/api/databases/${id}`, { deleteBackups: true })
  assert.equal(answer.status, 409)
  assert.match(answer.body.error.message, /off-site/)
  for (const backup of made) assert.ok(existsSync(fileOf(backup)), backup.path)
  assert.equal((await client.get(`/api/databases/${id}`)).status, 200)
  assert.equal((await client.delete(`/api/databases/${id}`, { deleteBackups: false })).status, 200)
})

test('a second app on the same folders stops before it touches anything', async () => {
  const unfinished = join(app.dir, 'backups', 'shop_20261223-030000Z.dump.partial')
  writeFileSync(unfinished, 'half')
  // In Docker the second one has a network of its own, so the port does not tell.
  await assert.rejects(startApp({ ...app.services.config, port: 0 }, pg.toolbox), /already/)
  assert.ok(existsSync(unfinished))
  app = await app.restart()
  client = await app.signedIn()
  assert.equal(existsSync(unfinished), false)
})

test('a file from version 1 can be copied off-site, with a description that has no secrets', async () => {
  const id = await addDatabase('From version 1')
  const backup = await makeBackup(id)
  renameSync(fileOf(backup), join(app.dir, 'backups', 'old_20250101_030000.dump'))
  const [old] = findNewFiles(app.services.backups, [])
  app.services.backups.update(old!.id, { database_id: id, origin: 'v1' })
  switchOffsite(true)
  const run = await client.finished(await client.post(`/api/backups/${old!.id}/offsite`))
  assert.equal(run.status, 'succeeded', run.log)
  assert.notEqual((await again({ id: old!.id } as Backup)).offsiteAt, null)
  const described = store.files.get('/box/old_20250101_030000.dump.json')!.toString()
  assert.equal(readManifest(described)?.id, old!.id)
  for (const text of [described, readFileSync(`${fileOf(backup)}.json`, 'utf8')]) {
    assert.deepEqual(Object.keys(JSON.parse(text).database).sort(), ['dbname', 'host', 'name', 'port'])
  }
})

/** What the app says about the search for backups in the storage. */
const search = async (): Promise<FoundOffsite> => {
  const answer = await client.post<FoundOffsite>('/api/settings/offsite/find')
  assert.equal(answer.status, 200, JSON.stringify(answer.body))
  return answer.body
}

test('strange and archived files in the storage do not get in the way of the others', async () => {
  switchOffsite(true)
  const backup = await makeBackup(await addDatabase('Strange names'), { offsite: true })
  const key = `/box/${backup.path}`
  const file = store.files.get(key)!
  const { id: _, ...about } = JSON.parse(store.files.get(`${key}.json`)!.toString())
  /** Puts a copy in the storage under another name, as if another server had made it. */
  const put = (path: string, id: string) => {
    store.files.set(`/box/${path}`, file)
    const text = JSON.stringify({ ...about, id: `bak_${id.padEnd(14, '0')}` })
    store.files.set(`/box/${path}.json`, Buffer.from(text))
  }
  store.files.clear()
  put('a/archived.dump', 'archived')
  store.archived.add('/box/a/archived.dump.json')
  put('b/../climbing.dump', 'climbing')
  put('/rootless.dump', 'rootless')
  put('c/broken.dump', 'broken')
  store.files.set('/box/c/broken.dump.json', Buffer.from('{'))
  put('server-1/shop/same.dump', 'server1')
  put('server-2/shop/same.dump', 'server2')

  // When the storage itself has a problem, it says so instead of skipping everything.
  store.cutOff.add('/box/c/broken.dump.json')
  const problem = await client.post('/api/settings/offsite/find')
  assert.deepEqual([problem.status, problem.body.error.code], [502, 'offsite-unavailable'])
  store.cutOff.clear()

  const { example, ...counts } = await search()
  assert.deepEqual(counts, { found: 3, skipped: 3 })
  assert.equal(example!.key, 'a/archived.dump')
  assert.match(example!.reason, /moved this file to its archive.+ Take it out of the archive/)
  app = await app.restart()
  client = await app.signedIn()
  for (const id of ['rootless', 'server1', 'server2']) {
    const found = (await client.get<Backup>(`/api/backups/bak_${id.padEnd(14, '0')}`)).body
    assert.deepEqual([found.local, found.databaseName], [false, 'Strange names'], id)
    const download = await client.get(`/api/backups/${found.id}/download`)
    assert.equal(download.status, 200)
    assert.ok(file.equals(download.body), id)
  }
  assert.equal((await again(backup)).local, true)
  assert.equal((await search()).found, 0)
})

test('a list that was made again knows the off-site copies, also after they moved', async () => {
  switchOffsite(true)
  store.files.clear()
  store.archived.clear()
  const { id, path } = await makeBackup(await addDatabase('New list'), { offsite: true })
  app.services.db.run('DELETE FROM backups')
  findNewFiles(app.services.backups, [])
  const keyOf = () => app.services.backups.require(id).offsite_key
  assert.equal(keyOf(), null)
  assert.deepEqual(await search(), { found: 1, skipped: 0, example: null })
  assert.equal(keyOf(), path)

  // Somebody copied everything to a folder of its own.
  for (const [key, bytes] of [...store.files]) {
    store.files.set(key.replace('/box/', '/box/moved/'), bytes)
    store.files.delete(key)
  }
  assert.deepEqual(await search(), { found: 1, skipped: 0, example: null })
  assert.equal(keyOf(), `moved/${path}`)
  assert.equal((await search()).found, 0)
})

test('clean-up does not complain about off-site storage that was switched off', async () => {
  const id = await addDatabase('Switched off')
  const { body: schedule } = await client.post('/api/schedules', {
    ...{ databaseId: id, name: 'Nightly', cron: '0 3 * * *', timezone: 'UTC', enabled: true },
    ...{ options: DEFAULT_DUMP_OPTIONS, testRestore: false, offsite: true, heartbeatUrl: null },
    retention: { keepLast: 1, keepDays: 0, daily: 0, weekly: 0, monthly: 0 },
  })
  const runNow = async () => client.finished(await client.post(`/api/schedules/${schedule.id}/run`))
  switchOffsite(true)
  assert.equal((await runNow()).status, 'succeeded')
  await client.put(`/api/schedules/${schedule.id}`, { ...schedule, offsite: false })
  switchOffsite(false)
  for (let night = 1; night <= 2; night++) {
    const run = await runNow()
    assert.equal(run.status, 'succeeded', run.log)
  }
  const left = await items<Backup>(client.get(`/api/backups?database=${id}`))
  assert.deepEqual(
    left.map(({ local, offsiteAt }) => [local, offsiteAt !== null]),
    [
      [true, false],
      [false, true],
    ],
  )

  // As soon as the storage is back, the copy that was left goes too.
  switchOffsite(true)
  assert.equal((await runNow()).status, 'succeeded')
  assert.equal((await items<Backup>(client.get(`/api/backups?database=${id}`))).length, 1)
})

test('copies that the storage deletes by itself do not stay in the list', async () => {
  switchOffsite(true, { mirrorDeletes: false })
  store.files.clear()
  app.services.db.run('DELETE FROM backups')
  const id = await addDatabase('Old copies')
  const { body: schedule } = await client.post('/api/schedules', {
    ...{ databaseId: id, name: 'Nightly', cron: '0 3 * * *', timezone: 'UTC', enabled: true },
    ...{ options: DEFAULT_DUMP_OPTIONS, testRestore: false, offsite: true, heartbeatUrl: null },
    retention: { keepLast: 2, keepDays: 0, daily: 0, weekly: 0, monthly: 0 },
  })
  for (let night = 1; night <= 4; night++) {
    const run = await client.finished(await client.post(`/api/schedules/${schedule.id}/run`))
    assert.equal(run.status, 'succeeded', run.log)
  }
  /** Where the backups are, the newest first. */
  const list = () => items<Backup>(client.get(`/api/backups?database=${id}`))
  const places = async () =>
    (await list()).map(({ local, offsiteAt }) =>
      [local && 'here', offsiteAt && 'off-site'].filter(Boolean).join(' and '),
    )
  const all = await list()
  const lose = ({ path }: Backup) => {
    for (const key of [`/box/${path}`, `/box/${path}.json`]) store.files.delete(key)
  }
  assert.deepEqual(await places(), ['here and off-site', 'here and off-site', 'off-site', 'off-site'])

  // The rules no longer keep the oldest one, so nobody misses it. The app notices when it starts.
  const kept = new Map(store.files)
  lose(all[3]!)
  app = await app.restart()
  client = await app.signedIn()
  for (let tries = 0; tries < 100 && (await list()).length === 4; tries++) await sleep(50)
  assert.deepEqual(await places(), ['here and off-site', 'here and off-site', 'off-site'])

  // One that should still be there is shown as missing.
  lose(all[1]!)
  unlinkSync(fileOf(all[1]!))
  app.services.backups.update(all[1]!.id, { local: 0 })
  await noticeMissingCopies(app.services)
  assert.deepEqual(await places(), ['here and off-site', '', 'off-site'])

  // What is there again is found again.
  for (const [key, bytes] of kept) store.files.set(key, bytes)
  assert.equal((await search()).found, 2)
  assert.deepEqual(await places(), ['here and off-site', 'off-site', 'off-site', 'off-site'])

  // After the folder was changed, the copies in the old one can still be used.
  switchOffsite(true, { prefix: 'other' })
  const copied = await client.finished(await client.post(`/api/backups/${all[0]!.id}/offsite`))
  assert.equal(copied.status, 'succeeded', copied.log)
  await noticeMissingCopies(app.services)
  assert.deepEqual(await places(), ['here and off-site', 'off-site', 'off-site', 'off-site'])

  // An empty bucket is another bucket, and not the end of every copy.
  store.files.clear()
  await noticeMissingCopies(app.services)
  assert.deepEqual(await places(), ['here and off-site', 'off-site', 'off-site', 'off-site'])
})

test('asking only for the size of a download opens no file', async () => {
  const backup = await makeBackup(await addDatabase('Headers only'))
  const Cookie = [...client.cookies].map(([name, value]) => `${name}=${value}`).join('; ')
  const open = () => readdirSync('/dev/fd').length
  const before = open()
  for (let count = 0; count < 40; count++) {
    const answer = await fetch(`${app.url}/api/backups/${backup.id}/download`, {
      method: 'HEAD',
      headers: { Cookie },
    })
    assert.equal(answer.status, 200)
    assert.equal(answer.headers.get('content-length'), String(backup.sizeBytes))
  }
  assert.ok(open() < before + 10, `${before} files were open, and then ${open()}`)
})
