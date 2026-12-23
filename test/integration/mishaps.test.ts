import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { after, before, beforeEach, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { findNewFiles, readManifest } from '../../server/data/find-files.ts'
import { startApp } from '../../server/main.ts'
import { checkArchive } from '../../server/pg/archive.ts'
import { DEFAULT_DUMP_OPTIONS } from '../../shared/options.ts'
import type { Backup, Run } from '../../shared/types.ts'
import { type Client, items, startTestApp, type TestApp } from '../helpers/app.ts'
import { startPostgres, type TestPostgres } from '../helpers/postgres.ts'

/** Things that go wrong around a backup, and must not cost a backup. */

let pg: TestPostgres
let app: TestApp
let client: Client
let store: Awaited<ReturnType<typeof startStore>>

before(async () => {
  pg = await startPostgres()
  store = await startStore()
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

/** Just enough of the S3 protocol to write a file, ask for its size and delete it. */
async function startStore() {
  const files = new Map<string, Buffer>()
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk)
    const key = request.url!
    if (request.method === 'PUT') files.set(key, Buffer.concat(chunks))
    const file = files.get(key)
    if (request.method === 'DELETE') files.delete(key)
    if (!file) return response.writeHead(404).end()
    response.setHeader('Content-Length', request.method === 'PUT' ? 0 : file.length)
    response.end(request.method === 'GET' ? file : undefined)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    files,
    endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    stop: () => {
      server.closeAllConnections()
      server.close()
    },
  }
}

const switchOffsite = (enabled: boolean) =>
  app.services.settings.set('offsite', {
    ...app.services.settings.get('offsite'),
    ...{ enabled, endpoint: store.endpoint, region: 'auto', bucket: 'box', prefix: '' },
    ...{ accessKeyId: 'key', secretAccessKey: 'secret', mirrorDeletes: true },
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

test('a folder that may not be read does not stop the app', async () => {
  const locked = join(app.dir, 'backups', 'lost+found')
  mkdirSync(locked, { mode: 0o000 })
  // Root may read everything, so then somebody else has to look.
  const isRoot = process.geteuid!() === 0
  if (isRoot) for (const dir of [app.dir, join(app.dir, 'backups')]) chmodSync(dir, 0o755)
  if (isRoot) process.seteuid!(65534)
  try {
    assert.deepEqual(findNewFiles(app.services.backups, []), [])
  } finally {
    if (isRoot) process.seteuid!(0)
    chmodSync(locked, 0o700)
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
