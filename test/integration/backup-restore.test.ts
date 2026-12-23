import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { pgEnv } from '../../server/pg/connection.ts'
import { DEFAULT_DUMP_OPTIONS } from '../../shared/options.ts'
import type { DumpOptions } from '../../shared/schemas.ts'
import type { Backup } from '../../shared/types.ts'
import { type Client, items, makeFolder, startTestApp, type TestApp, USER } from '../helpers/app.ts'
import { FINGERPRINT, startPostgres, type TestPostgres, TRICKY_DATA } from '../helpers/postgres.ts'

let pg: TestPostgres
let app: TestApp
let client: Client
let shop: string
let original: string

const connection = (target: ReturnType<TestPostgres['target']>, name = target.dbname) => ({
  name,
  host: target.host,
  port: target.port,
  dbname: target.dbname,
  username: target.username,
  password: target.password,
  sslMode: 'prefer',
})
const makeBackup = async (options: Partial<DumpOptions> = {}, more = {}) => {
  const run = await client.finished(
    await client.post(`/api/databases/${shop}/backup`, {
      options: { ...DEFAULT_DUMP_OPTIONS, ...options },
      testRestore: false,
      offsite: false,
      ...more,
    }),
  )
  assert.equal(run.status, 'succeeded', JSON.stringify(run.error ?? run.summary))
  return (await client.get<Backup>(`/api/backups/${run.backupId}`)).body
}

before(async () => {
  pg = await startPostgres()
  const target = await pg.createDatabase('shop', TRICKY_DATA)
  original = await pg.sql(FINGERPRINT, 'shop')
  app = await startTestApp({ toolbox: pg.toolbox })
  client = await app.signedIn()
  const made = await client.post('/api/databases', connection(target))
  assert.equal(made.status, 201)
  shop = made.body.id
})
after(async () => {
  await app?.stop()
  await pg?.stop()
})

describe('backup and restore', { concurrency: 2 }, () => {
  const kinds: [string, Partial<DumpOptions>, ownership: boolean, readerMayRead: boolean][] = [
    ['custom', {}, true, true],
    ['zstd', { compression: 'zstd' }, true, true],
    ['uncompressed', { compression: 'none' }, false, false],
    ['sql', { format: 'plain' }, true, true],
    ['uncompressed_sql', { format: 'plain', compression: 'none' }, false, true],
    ['portable_sql', { format: 'plain', portable: true, ownership: false }, false, false],
  ]
  for (const [name, options, ownership, readerMayRead] of kinds) {
    test(`${name}: every value and object comes back the same`, async () => {
      const backup = await makeBackup(options, { testRestore: true })
      assert.equal(backup.verification, 'restorable', backup.verificationDetail?.message)
      assert.equal(backup.verificationDetail?.rows, 503)
      const dbname = `restored_${name}`
      const run = await client.finished(
        await client.post(`/api/backups/${backup.id}/restore`, {
          mode: 'new',
          databaseId: shop,
          dbname,
          ownership,
        }),
      )
      assert.equal(run.status, 'succeeded', `${run.error?.message}\n${run.log.slice(-1500)}`)
      assert.equal(await pg.sql(FINGERPRINT, dbname), original)
      const canRead = await pg.sql(`SELECT has_table_privilege('reader', 'sales.orders', 'SELECT');`, dbname)
      assert.equal(canRead, readerMayRead ? 't' : 'f')
      await pg.sql(`DROP DATABASE "${dbname}";`)
    })
  }
})

test('backups that version 1 made with a newer pg_dump can be tested and restored', async () => {
  const dir = makeFolder()
  mkdirSync(join(dir, 'backups'))
  // Version 1 had one pg_dump for all servers, and that writes settings of its own version.
  for (const [format, ending] of ['custom .dump', 'plain .sql', 'tar .tar'].map((line) => line.split(' '))) {
    const file = join(dir, 'backups', `shop_${format}_20261201_020000${ending}`)
    const { status, stderr } = spawnSync(
      join(pg.toolbox.newest.dir, 'pg_dump'),
      ['--no-password', `--format=${format}`, `--file=${file}`],
      { env: pgEnv(pg.target('shop'), dir), encoding: 'utf8' },
    )
    assert.equal(status, 0, stderr)
  }
  const old = await startTestApp({ dir, toolbox: pg.toolbox })
  try {
    const visitor = await old.signedIn()
    const { id } = (await visitor.post('/api/databases', connection(pg.target('shop')))).body
    const backups = await items<Backup>(visitor.get('/api/backups'))
    assert.deepEqual(backups.map((backup) => backup.format).sort(), ['custom', 'plain', 'tar'])
    for (const { id: backup, format } of backups) {
      const tested = await visitor.finished(
        await visitor.post(`/api/backups/${backup}/verify`, { testRestore: true }),
      )
      assert.equal(
        tested.status,
        'succeeded',
        `${format}: ${tested.error?.message}\n${tested.log.slice(-1500)}`,
      )
      const dbname = `from_${format}`
      const run = await visitor.finished(
        await visitor.post(`/api/backups/${backup}/restore`, {
          mode: 'new',
          databaseId: id,
          dbname,
          ownership: true,
        }),
      )
      assert.equal(run.status, 'succeeded', `${format}: ${run.error?.message}\n${run.log.slice(-1500)}`)
      assert.equal(await pg.sql(FINGERPRINT, dbname), original, format)

      if (format !== 'plain') {
        await pg.sql('DELETE FROM sales.orders;', dbname)
        const target = { ...connection(pg.target(dbname)), name: dbname }
        const live = (await visitor.post('/api/databases', target)).body.id
        const replaced = await visitor.finished(
          await visitor.post(`/api/backups/${backup}/restore`, {
            mode: 'replace',
            databaseId: live,
            confirm: dbname,
            ownership: true,
            safetyBackup: false,
          }),
        )
        assert.equal(
          replaced.status,
          'succeeded',
          `${format}: ${replaced.error?.message}\n${replaced.log.slice(-1500)}`,
        )
        assert.equal(await pg.sql(FINGERPRINT, dbname), original, format)
      }
      await pg.sql(`DROP DATABASE "${dbname}";`)
    }
  } finally {
    await old.stop()
  }
})

test('replacing a database is all or nothing, and a safety backup is made first', async () => {
  const target = await pg.createDatabase('live', TRICKY_DATA)
  const live = (await client.post('/api/databases', connection(target))).body.id
  const first = await client.finished(
    await client.post(`/api/databases/${live}/backup`, {
      options: DEFAULT_DUMP_OPTIONS,
      testRestore: false,
      offsite: false,
    }),
  )
  await pg.sql(
    "DELETE FROM sales.orders WHERE id > 10; UPDATE public.customers SET name = 'changed';",
    'live',
  )
  const changed = await pg.sql(FINGERPRINT, 'live')

  const request = { mode: 'replace', databaseId: live, confirm: 'live', ownership: true, safetyBackup: true }
  const wrongName = await client.post(`/api/backups/${first.backupId}/restore`, {
    ...request,
    confirm: 'shop',
  })
  assert.equal(wrongName.status, 422)

  // Something outside the backup depends on a table in it: PostgreSQL refuses, and nothing may change.
  await pg.sql(
    'SET ROLE app; CREATE TABLE public.later (id bigint REFERENCES public.customers (id));',
    'live',
  )
  const refused = await client.finished(await client.post(`/api/backups/${first.backupId}/restore`, request))
  assert.equal(refused.status, 'failed')
  assert.equal(refused.error?.code, 'depended-on')
  assert.equal(await pg.sql(FINGERPRINT, 'live'), changed)

  await pg.sql('DROP TABLE public.later;', 'live')
  const done = await client.finished(await client.post(`/api/backups/${first.backupId}/restore`, request))
  assert.equal(done.status, 'succeeded', `${done.error?.message}\n${done.log.slice(-1500)}`)
  assert.equal(await pg.sql(FINGERPRINT, 'live'), original)

  const backups = await items<Backup>(client.get(`/api/backups?database=${live}`))
  assert.equal(backups.length, 3)
  assert.match(backups[0]!.note ?? '', /^Made before live_.* was restored$/)
})

test('a failed restore removes the database it created, and never an existing one', async () => {
  await pg.createDatabase('taken')
  const backup = await makeBackup()
  const restore = (dbname: string, ownership = true) =>
    client.post(`/api/backups/${backup.id}/restore`, { mode: 'new', databaseId: shop, dbname, ownership })
  const exists = await client.finished(await restore('taken'))
  assert.equal(exists.error?.code, 'database-exists')
  assert.equal(await pg.sql("SELECT count(*) FROM pg_database WHERE datname = 'taken';"), '1')

  // Restoring access rights fails when the role is missing.
  const file = join(app.dir, 'backups', backup.path)
  const bytes = readFileSync(file)
  bytes[Math.floor(bytes.length / 2)]! ^= 0xff
  writeFileSync(file, bytes)
  const damaged = await client.finished(await restore('never_there'))
  assert.equal(damaged.status, 'failed')
  assert.match(damaged.error!.message, /damaged|checksum/)
  assert.equal(await pg.sql("SELECT count(*) FROM pg_database WHERE datname = 'never_there';"), '0')
  assert.equal((await client.get(`/api/backups/${backup.id}`)).body.verification, 'failed')
})

test('trouble with the test server is not blamed on the backup', async () => {
  // Only sleeps in the test server, so that there is time to kill it.
  const target = await pg.createDatabase(
    'fragile',
    `SET ROLE app;
     CREATE TABLE numbers (n int);
     INSERT INTO numbers VALUES (1);
     CREATE FUNCTION wait(n int) RETURNS int LANGUAGE plpgsql IMMUTABLE AS $$
     BEGIN
       IF current_database() = 'restored' THEN PERFORM pg_sleep(60); END IF;
       RETURN n;
     END $$;
     CREATE INDEX ON numbers (wait(n));`,
  )
  const { id } = (await client.post('/api/databases', connection(target))).body
  /** The temporary server and its connection that builds the index, once that has begun. */
  const findProcesses = () => {
    const list = spawnSync('ps', ['-A', '-o', 'pid=,ppid=,args='], { encoding: 'utf8' }).stdout.split('\n')
    const processes = list.map((line) => line.trim().split(/\s+/))
    const server = processes.find((words) =>
      words.join(' ').includes(`-D ${app.services.config.sandboxDir}/`),
    )
    const session = processes.find(
      ([, parent, ...words]) => parent === server?.[0] && /restorer .*CREATE INDEX/.test(words.join(' ')),
    )
    return server && session ? { server: Number(server[0]), session: Number(session[0]) } : null
  }
  for (const [format, victim] of [
    ['custom', 'one connection'],
    ['plain', 'everything'],
  ]) {
    const started = await client.post(`/api/databases/${id}/backup`, {
      options: { ...DEFAULT_DUMP_OPTIONS, format },
      testRestore: true,
      offsite: false,
    })
    let found = findProcesses()
    while (!found) {
      await sleep(50)
      found = findProcesses()
    }
    process.kill(victim === 'everything' ? found.server : found.session, 'SIGKILL')
    const run = await client.finished(started)
    assert.equal(run.status, 'warning', `${run.summary}\n${run.log.slice(-1500)}`)
    assert.match(JSON.stringify(run), /The test restore could not be done\. T/)
    const backup = (await client.get<Backup>(`/api/backups/${run.backupId}`)).body
    assert.equal(backup.verification, 'intact', format)
  }
})

test('a failed backup leaves no file and no entry behind', async () => {
  const target = await pg.createDatabase(
    'locked_down',
    'CREATE TABLE secret (id int); INSERT INTO secret VALUES (1);',
  )
  const id = (await client.post('/api/databases', connection(target, 'Locked down'))).body.id
  const run = await client.finished(
    await client.post(`/api/databases/${id}/backup`, {
      options: DEFAULT_DUMP_OPTIONS,
      testRestore: true,
      offsite: false,
    }),
  )
  assert.equal(run.status, 'failed')
  assert.equal(run.error?.code, 'permission')
  assert.match(run.error?.hint ?? '', /GRANT pg_read_all_data TO "app"/)
  assert.deepEqual(readdirSync(join(app.dir, 'backups', 'locked-down')), [])
  assert.equal((await items(client.get(`/api/backups?database=${id}`))).length, 0)
  assert.equal((await client.get(`/api/databases/${id}`)).body.health.state, 'failing')
})

test('encrypted backups: unreadable on disk, readable here, and lost without the key', async () => {
  assert.equal((await client.put('/api/settings/encryption', { enabled: true })).status, 200)
  const backup = await makeBackup({ format: 'plain', compression: 'none' }, { testRestore: true })
  assert.equal(backup.encrypted, true)
  assert.equal(backup.verification, 'restorable')
  const file = readFileSync(join(app.dir, 'backups', backup.path))
  assert.ok(file.toString('latin1').startsWith('age-encryption.org/v1'))
  assert.ok(!file.includes('customers'))

  const plain = await client.get<Buffer>(`/api/backups/${backup.id}/download`)
  assert.ok(plain.body.toString().includes('CREATE TABLE public.customers'))
  assert.match(plain.headers.get('content-disposition')!, /filename="shop_\d{8}-\d{6}Z\.sql"/)
  const stored = await client.get<Buffer>(`/api/backups/${backup.id}/download?as=stored`)
  assert.ok(stored.body.equals(file))

  const key = await client.post('/api/settings/encryption/key')
  assert.match(key.body.identity, /^AGE-SECRET-KEY-/)
  await client.put('/api/settings/encryption', { enabled: false })
  assert.equal((await makeBackup()).encrypted, false)
  // Turning encryption off keeps the key, so older backups stay readable.
  assert.equal((await client.get(`/api/backups/${backup.id}/download`)).status, 200)
})

test('downloads can be continued', async () => {
  const backup = await makeBackup()
  const all = readFileSync(join(app.dir, 'backups', backup.path))
  const path = `/api/backups/${backup.id}/download`
  const part = await client.get<Buffer>(path, { Range: 'bytes=100-199' })
  assert.equal(part.status, 206)
  assert.equal(part.headers.get('content-range'), `bytes 100-199/${all.length}`)
  assert.ok(part.body.equals(all.subarray(100, 200)))
  assert.equal((await client.get(path, { Range: `bytes=${all.length}-` })).status, 416)
  assert.ok((await client.get<Buffer>(path, { Range: 'bytes=-10' })).body.equals(all.subarray(-10)))
})

test('a run can be cancelled, and then leaves nothing behind', async () => {
  await pg.sql('SET ROLE app; CREATE TABLE public.held (id int);', 'shop')
  // Holds a lock that pg_dump has to wait for.
  const lock = pg.sql('BEGIN; LOCK TABLE public.held; SELECT pg_sleep(3); COMMIT;', 'shop')
  await new Promise((resolve) => setTimeout(resolve, 200))
  const started = await client.post(`/api/databases/${shop}/backup`, {
    options: DEFAULT_DUMP_OPTIONS,
    testRestore: false,
    offsite: false,
  })
  await new Promise((resolve) => setTimeout(resolve, 600))
  assert.equal((await client.post(`/api/runs/${started.body.id}/cancel`)).status, 200)
  const run = await client.finished(started)
  assert.equal(run.status, 'cancelled')
  assert.equal(run.summary, `Stopped by ${USER.username}.`)
  const left = readdirSync(join(app.dir, 'backups', 'shop')).filter((name) => name.endsWith('.partial'))
  assert.deepEqual(left, [])
  await lock
  await pg.sql('DROP TABLE public.held;', 'shop')
})

test('stopping a restore says what really happened to the database', async () => {
  // Every row of this table takes a tenth of a second to index, and again to analyze.
  const target = await pg.createDatabase(
    'slow',
    `SET ROLE app;
     CREATE FUNCTION slow(int) RETURNS int LANGUAGE plpgsql IMMUTABLE AS
       $$ BEGIN PERFORM pg_sleep(0.1); RETURN $1; END $$;
     CREATE TABLE numbers AS SELECT generate_series(1, 15) AS id;
     CREATE INDEX ON numbers (slow(id));`,
  )
  const { id } = (await client.post('/api/databases', connection(target))).body
  const backup = await client.finished(
    await client.post(`/api/databases/${id}/backup`, {
      options: DEFAULT_DUMP_OPTIONS,
      testRestore: false,
      offsite: false,
    }),
  )
  const table = () => pg.sql("SELECT 'public.numbers'::regclass::oid;", 'slow')
  const before = await table()
  const replace = async (stopWhen: () => Promise<unknown>) => {
    const started = await client.post(`/api/backups/${backup.backupId}/restore`, {
      mode: 'replace',
      databaseId: id,
      confirm: 'slow',
      ownership: true,
      safetyBackup: false,
    })
    await stopWhen()
    assert.equal((await client.post(`/api/runs/${started.body.id}/cancel`)).status, 200)
    return client.finished(started)
  }

  const halfway = await replace(async () => {
    const indexing =
      "SELECT count(*) FROM pg_stat_activity WHERE query LIKE 'CREATE INDEX%' AND datname = 'slow';"
    while ((await pg.sql(indexing)) === '0') await sleep(50)
  })
  assert.equal(halfway.status, 'cancelled', halfway.log)
  assert.match(halfway.log, /Nothing was changed: the whole restore was undone\./)
  assert.equal(halfway.steps.at(-1)?.status, 'skipped', 'stopping is not a failure')
  assert.equal(await table(), before)

  const tooLate = await replace(async () => {
    while ((await table()) === before) await sleep(50)
  })
  assert.equal(tooLate.status, 'warning', tooLate.log)
  assert.equal(tooLate.summary, 'This was stopped when the new contents were already in place.')
  assert.equal(await pg.sql('SELECT count(*) FROM public.numbers;', 'slow'), '15')
})

test('names with quotes, spaces and options in them stay names', async () => {
  const name = 'odd "db" --file=/tmp/x host=evil'
  await pg.sql('DROP DATABASE IF EXISTS "odd ""db"" --file=/tmp/x host=evil";')
  await pg.sql('CREATE DATABASE "odd ""db"" --file=/tmp/x host=evil" OWNER app;')
  await pg.sql(
    'SET ROLE app; CREATE SCHEMA "my "" schema"; CREATE TABLE "my "" schema"."a.b" (i int); INSERT INTO "my "" schema"."a.b" VALUES (1); CREATE SCHEMA other;',
    name,
  )
  const id = (await client.post('/api/databases', connection(pg.target(name, 'app'), 'Odd'))).body.id
  const run = await client.finished(
    await client.post(`/api/databases/${id}/backup`, {
      options: { ...DEFAULT_DUMP_OPTIONS, includeSchemas: ['my " schema'] },
      testRestore: true,
      offsite: false,
    }),
  )
  assert.equal(run.status, 'succeeded', `${run.error?.message}\n${run.log.slice(-800)}`)
  assert.ok(!existsSync('/tmp/x'))
  const missing = await client.finished(
    await client.post(`/api/databases/${id}/backup`, {
      options: { ...DEFAULT_DUMP_OPTIONS, includeSchemas: ['gone'] },
      testRestore: false,
      offsite: false,
    }),
  )
  assert.equal(missing.error?.code, 'nothing-selected')
  await pg.sql('DROP DATABASE "odd ""db"" --file=/tmp/x host=evil";')
})
