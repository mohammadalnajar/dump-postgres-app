import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { AwsClient } from 'aws4fetch'
import { S3 } from '../../server/offsite/s3.ts'
import { DEFAULT_DUMP_OPTIONS } from '../../shared/options.ts'
import { KEEP_EVERYTHING } from '../../shared/retention.ts'
import type { Backup } from '../../shared/types.ts'
import { type Client, items, makeFolder, startTestApp, type TestApp } from '../helpers/app.ts'
import { FINGERPRINT, freePort, startPostgres, type TestPostgres, TRICKY_DATA } from '../helpers/postgres.ts'

/**
 * Runs against a real server that speaks the S3 protocol. For example:
 *
 *   docker run -d -p 7070:7070 -e ROOT_ACCESS_KEY=test-key -e ROOT_SECRET_KEY=test-secret \
 *     versity/versitygw posix /tmp
 *   TEST_S3_ENDPOINT=http://127.0.0.1:7070 npm run test:integration
 *
 * Other servers work too. SeaweedFS creates a missing bucket by itself, so
 * there the check for a wrong bucket name fails.
 */
const endpoint = process.env.TEST_S3_ENDPOINT
const accessKeyId = process.env.TEST_S3_ACCESS_KEY ?? 'test-key'
const secretAccessKey = process.env.TEST_S3_SECRET_KEY ?? 'test-secret'
const skip = endpoint ? false : 'set TEST_S3_ENDPOINT to run the off-site tests'
const bucket = `pgb-test-${Date.now()}`
const region = 'us-east-1'

let pg: TestPostgres
let app: TestApp
let client: Client
let storage: S3
let shop: string
let original: string

const settings = (more = {}) => ({
  enabled: true,
  endpoint,
  region,
  bucket,
  prefix: 'servers/one',
  accessKeyId,
  secretAccessKey,
  mirrorDeletes: false,
  ...more,
})

before(async () => {
  if (skip) return
  // The app never creates a bucket, so the test does it.
  const maker = new AwsClient({ accessKeyId, secretAccessKey, region, service: 's3' })
  const made = await maker.fetch(`${endpoint}/${bucket}`, { method: 'PUT' })
  assert.equal(made.status, 200, await made.text())
  storage = new S3({
    endpoint: endpoint!,
    region,
    bucket,
    prefix: 'servers/one',
    accessKeyId,
    secretAccessKey,
  })
  pg = await startPostgres()
  const target = await pg.createDatabase('shop', TRICKY_DATA)
  original = await pg.sql(FINGERPRINT, 'shop')
  app = await startTestApp({ toolbox: pg.toolbox })
  client = await app.signedIn()
  shop = (await client.post('/api/databases', { name: 'shop', ...target, sslRootCert: undefined })).body.id
})
after(async () => {
  await app?.stop()
  await pg?.stop()
})

test('wrong settings are explained and not saved', { skip }, async () => {
  const save = async (more: object) => (await client.put('/api/settings/offsite', settings(more))).body.error
  assert.match((await save({ secretAccessKey: 'wrong' })).message, /signature|does not allow/)
  assert.match(
    (await save({ accessKeyId: 'nobody' })).message,
    /does not know this access key|does not allow/,
  )
  assert.match((await save({ bucket: 'not-there' })).message, /no bucket called “not-there”/)
  assert.match(
    (await save({ endpoint: `http://127.0.0.1:${await freePort()}` })).message,
    /nothing accepts connections there/,
  )
  assert.equal((await client.get('/api/settings')).body.offsite.enabled, false)
  const refused = await client.post(`/api/databases/${shop}/backup`, {
    options: DEFAULT_DUMP_OPTIONS,
    testRestore: false,
    offsite: true,
  })
  assert.equal(refused.status, 409)
})

test('files of every size arrive unchanged', { skip }, async () => {
  const dir = makeFolder()
  // One request, exactly at the limit, and in several parts.
  for (const size of [0, 1000, 16 * 1024 * 1024, 40_000_001]) {
    const bytes = randomBytes(size)
    const path = join(dir, `file-${size}`)
    writeFileSync(path, bytes)
    const key = storage.key(`odd names/a b+c (1)!'*~ é & <x>-${size}.bin`)
    await storage.putFile(key, path)
    const got = await storage.getFile(key, `${path}-back`)
    assert.equal(got.sizeBytes, size)
    assert.equal(got.sha256, createHash('sha256').update(bytes).digest('hex'))
    assert.ok((await storage.list()).includes(key))
    await storage.remove(key)
    // Deleting twice is fine.
    await storage.remove(key)
  }
  assert.deepEqual(await storage.list(), [])
  rmSync(dir, { recursive: true })
})

test('a backup is copied, survives here-only deletion, and can be tested and restored from there', {
  skip,
}, async () => {
  assert.equal((await client.put('/api/settings/offsite', settings())).status, 200)
  await client.put('/api/settings/encryption', { enabled: true })
  const run = await client.finished(
    await client.post(`/api/databases/${shop}/backup`, {
      options: DEFAULT_DUMP_OPTIONS,
      testRestore: false,
      offsite: true,
    }),
  )
  assert.equal(run.status, 'succeeded', run.log)
  const backup = (await client.get<Backup>(`/api/backups/${run.backupId}`)).body
  assert.ok(backup.offsiteAt)
  assert.deepEqual(await storage.list(), [`servers/one/${backup.path}`, `servers/one/${backup.path}.json`])
  const file = join(app.dir, 'backups', backup.path)
  const bytes = readFileSync(file)

  assert.equal((await client.delete(`/api/backups/${backup.id}`, { offsite: false })).status, 200)
  assert.equal(existsSync(file), false)
  const still = (await client.get<Backup>(`/api/backups/${backup.id}`)).body
  assert.equal(still.local, false)
  assert.ok((await client.get<Buffer>(`/api/backups/${backup.id}/download?as=stored`)).body.equals(bytes))

  const verify = await client.finished(
    await client.post(`/api/backups/${backup.id}/verify`, { testRestore: true }),
  )
  assert.equal(verify.status, 'succeeded', verify.log)
  assert.deepEqual(
    verify.steps.map((step) => step.key),
    ['fetch', 'check', 'test'],
  )
  const restore = await client.finished(
    await client.post(`/api/backups/${backup.id}/restore`, {
      ...{ mode: 'new', databaseId: shop, dbname: 'from_far', ownership: true },
    }),
  )
  assert.equal(restore.status, 'succeeded', restore.log)
  assert.equal(await pg.sql(FINGERPRINT, 'from_far'), original)
  await pg.sql('DROP DATABASE from_far;')
})

test('after losing the server, a new installation finds and restores everything', { skip }, async () => {
  const key = (await client.post('/api/settings/encryption/key')).body.identity as string
  const fresh = await startTestApp({ toolbox: pg.toolbox })
  try {
    const visitor = await fresh.signedIn()
    const target = pg.target('shop', 'app')
    const id = (
      await visitor.post('/api/databases', { name: 'Shop again', ...target, sslRootCert: undefined })
    ).body.id
    assert.equal((await visitor.put('/api/settings/offsite', settings())).status, 200)
    assert.equal((await visitor.post('/api/settings/offsite/find')).body.found, 1)
    assert.equal((await visitor.post('/api/settings/offsite/find')).body.found, 0)
    const [backup] = await items<Backup>(visitor.get('/api/backups'))
    assert.equal(backup!.databaseId, id)
    assert.equal(backup!.encrypted, true)
    const request = { mode: 'new', databaseId: id, dbname: 'after_loss', ownership: true }
    // Without the key it cannot be read, and the app says so before it starts.
    assert.equal(
      (await visitor.post(`/api/backups/${backup!.id}/restore`, request)).body.error.code,
      'no-key',
    )
    assert.equal(
      (await visitor.put('/api/settings/encryption/key', { key: 'AGE-SECRET-KEY-1NOPE' })).status,
      422,
    )
    assert.equal((await visitor.put('/api/settings/encryption/key', { key })).status, 200)
    const run = await visitor.finished(await visitor.post(`/api/backups/${backup!.id}/restore`, request))
    assert.equal(run.status, 'succeeded', run.log)
    assert.equal(await pg.sql(FINGERPRINT, 'after_loss'), original)
    await pg.sql('DROP DATABASE after_loss;')
  } finally {
    await fresh.stop()
  }
})

test('clean-up can remove off-site copies too, or leave them', { skip }, async () => {
  const schedule = {
    ...{ databaseId: shop, name: 'Hourly', cron: '0 * * * *', timezone: 'UTC', enabled: true },
    options: DEFAULT_DUMP_OPTIONS,
    retention: { ...KEEP_EVERYTHING, keepLast: 1 },
    ...{ testRestore: false, offsite: true, heartbeatUrl: null },
  }
  const { id, nextRunAt } = (await client.post('/api/schedules', schedule)).body
  const count = async () => (await storage.list()).filter((key) => !key.endsWith('.json')).length
  const start = await count()
  const tick = async (hours: number) => {
    app.scheduler.tick(nextRunAt + hours * 3_600_000)
    await app.runner.idle()
  }
  for (const hours of [0, 1]) await tick(hours)
  // The first one is gone here, and kept there.
  assert.equal(await count(), start + 2)
  const own = async () =>
    (await items<Backup>(client.get(`/api/backups?database=${shop}`))).filter(
      (backup) => backup.scheduleId === id,
    )
  assert.deepEqual(
    (await own()).map((backup) => backup.local),
    [true, false],
  )
  await client.put('/api/settings/offsite', settings({ mirrorDeletes: true }))
  await tick(2)
  assert.deepEqual(
    (await own()).map((backup) => backup.local),
    [true],
  )
  assert.equal(await count(), start + 1)
})
