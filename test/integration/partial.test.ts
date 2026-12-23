import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { DEFAULT_DUMP_OPTIONS } from '../../shared/options.ts'
import type { DumpOptions } from '../../shared/schemas.ts'
import type { Backup, Run, RunDetail } from '../../shared/types.ts'
import { type Client, items, makeFolder, startTestApp, type TestApp } from '../helpers/app.ts'
import { FINGERPRINT, startPostgres, type TestPostgres, TRICKY_DATA } from '../helpers/postgres.ts'

/** Backups that do not have everything, or that have something wrong in them. */

let pg: TestPostgres
let app: TestApp
let client: Client
let shop: string
let original: string

const FORMATS = ['custom', 'plain'] as const

before(async () => {
  pg = await startPostgres()
  await pg.createDatabase(
    'parts',
    `${TRICKY_DATA}
     SET ROLE app;
     CREATE TYPE public.state AS ENUM ('new', 'done');
     CREATE SCHEMA tasks;
     CREATE TABLE tasks.list (id int, state public.state);
     INSERT INTO tasks.list VALUES (1, 'new'), (2, 'done');`,
  )
  original = await pg.sql(FINGERPRINT, 'parts')
  app = await startTestApp({ toolbox: pg.toolbox })
  client = await app.signedIn()
  shop = await addDatabase('parts')
})
after(async () => {
  await app?.stop()
  await pg?.stop()
})

const addDatabase = async (name: string, visitor = client): Promise<string> => {
  const { host, port, dbname, username, password } = pg.target(name, 'app')
  const connection = { name, host, port, dbname, username, password, sslMode: 'prefer' }
  const answer = await visitor.post('/api/databases', connection)
  assert.equal(answer.status, 201, JSON.stringify(answer.body))
  return answer.body.id
}
const backUp = async (
  options: Partial<DumpOptions>,
  databaseId = shop,
): Promise<{ run: RunDetail; backup: Backup }> => {
  const run = await client.finished(
    await client.post<Run>(`/api/databases/${databaseId}/backup`, {
      options: { ...DEFAULT_DUMP_OPTIONS, ...options },
      testRestore: true,
      offsite: false,
    }),
  )
  return { run, backup: (await client.get<Backup>(`/api/backups/${run.backupId}`)).body }
}
const intoNew = (backup: Backup, dbname: string) =>
  client.post<Run>(`/api/backups/${backup.id}/restore`, {
    ...{ mode: 'new', databaseId: shop, dbname, ownership: true },
  })
const into = (mode: 'replace' | 'add', backup: Backup, databaseId: string, confirm: string, more = {}) =>
  client.post<Run>(`/api/backups/${backup.id}/restore`, {
    ...{ mode, databaseId, confirm, safetyBackup: false },
    ...(mode === 'replace' ? { ownership: true } : {}),
    ...more,
  })
const exists = async (dbname: string) =>
  (await pg.sql(`SELECT count(*) FROM pg_database WHERE datname = '${dbname}';`)) === '1'
const drop = (dbname: string) => pg.sql(`DROP DATABASE "${dbname}";`)
const why = (run: RunDetail) => `${run.error?.message ?? run.summary}\n${run.log.slice(-2000)}`

test('a backup of one schema can be restored when its test says so, and only then', async () => {
  for (const format of FORMATS) {
    // The orders belong to customers in another schema, so one foreign key has to be left out.
    const orders = await backUp({ format, includeSchemas: ['sales'] })
    const skipped =
      'Skipped 1 statement about things that are not in this backup (relation "public.customers" does not exist).'
    assert.equal(orders.run.status, 'succeeded', why(orders.run))
    assert.equal(orders.backup.verification, 'restorable')
    assert.ok(orders.backup.verificationDetail?.notes?.includes(skipped))
    const restored = await client.finished(await intoNew(orders.backup, 'only_sales'))
    assert.equal(restored.status, 'warning', why(restored))
    assert.equal(restored.summary, skipped)
    assert.equal(
      await pg.sql('SELECT count(*), sum(total) FROM sales.orders;', 'only_sales'),
      '500|137775.00',
    )
    await drop('only_sales')

    // Without a type from another schema this table cannot be made at all.
    const tasks = await backUp({ format, includeSchemas: ['tasks'] })
    const lost =
      /The backup has 1 table and 2 rows, but 0 tables and 0 rows arrived\. Skipped \d statements about things that are not in this backup \(type "public\.state" does not exist\)\.$/
    assert.equal(tasks.run.error?.code, 'test-failed', why(tasks.run))
    assert.match(tasks.run.error!.message, lost)
    assert.match(tasks.run.error!.hint!, /something from another schema/)
    assert.equal(tasks.backup.verification, 'failed')
    const failed = await client.finished(await intoNew(tasks.backup, 'only_tasks'))
    assert.equal(failed.error?.code, 'parts-missing', why(failed))
    assert.match(failed.error!.message, lost)
    assert.equal(await exists('only_tasks'), false, 'an incomplete database is not left behind')
  }
})

test('one schema can be put back into a database that has the rest', async () => {
  const { backup } = await backUp({ includeSchemas: ['sales'] })
  await pg.createDatabase('live_parts', TRICKY_DATA)
  await pg.sql('DELETE FROM sales.orders; REFRESH MATERIALIZED VIEW sales.totals;', 'live_parts')
  const live = await addDatabase('live_parts')
  const done = await client.finished(await into('replace', backup, live, 'live_parts'))
  assert.equal(done.status, 'succeeded', why(done))
  assert.equal(await pg.sql(FINGERPRINT, 'live_parts'), original)

  await pg.createDatabase('bare_parts', 'SET ROLE app; CREATE TABLE keep (id int);')
  const bare = await addDatabase('bare_parts')
  const refused = await client.finished(await into('replace', backup, bare, 'bare_parts'))
  assert.equal(refused.error?.code, 'not-there', why(refused))
  assert.match(
    refused.error!.message,
    /“bare_parts” does not have: relation "public\.customers" does not exist/,
  )
  const tables =
    "SELECT string_agg(relname, ' ') FROM pg_class WHERE relkind = 'r' AND relowner = 'app'::regrole;"
  assert.equal(await pg.sql(tables, 'bare_parts'), 'keep', 'nothing was changed')
})

test('an extension that the chosen schema needs is in the backup', async () => {
  await pg.createDatabase(
    'people',
    `SET ROLE app;
     CREATE SCHEMA tools;
     CREATE EXTENSION citext WITH SCHEMA tools;
     CREATE EXTENSION pg_trgm WITH SCHEMA public;
     CREATE EXTENSION hstore WITH SCHEMA public;
     CREATE SCHEMA people;
     CREATE TABLE people.users (id int PRIMARY KEY, names tools.citext[], about text);
     CREATE INDEX ON people.users USING gin (about public.gin_trgm_ops);
     INSERT INTO people.users VALUES (1, '{Ada,Zoë}', 'likes maps');`,
  )
  const people = await addDatabase('people')
  for (const format of FORMATS) {
    const { run, backup } = await backUp({ format, includeSchemas: ['people'] }, people)
    assert.equal(run.status, 'succeeded', why(run))
    assert.equal(backup.verification, 'restorable')
    assert.deepEqual(backup.contents?.extensions, ['citext', 'pg_trgm'], 'and nothing that it does not need')
    const restored = await client.finished(await intoNew(backup, 'people_again'))
    assert.equal(restored.status, 'succeeded', why(restored))
    const found = await pg.sql(
      `SELECT names @> '{ADA}'::tools.citext[], (SELECT count(*) FROM pg_indexes WHERE schemaname = 'people') FROM people.users;`,
      'people_again',
    )
    assert.equal(found, 't|2')
    await drop('people_again')
  }
})

test('a backup with only rows is added to the same tables, completely or not at all', async () => {
  const structure = await backUp({ contents: 'schema' })
  for (const format of FORMATS) {
    const { run, backup } = await backUp({ format, contents: 'data' })
    // It cannot be tested, and nobody can change that. So it is not worth a warning every night.
    assert.equal(run.status, 'succeeded', why(run))
    const step = run.steps.find(({ key }) => key === 'test')
    assert.equal(step?.status, 'skipped')
    assert.match(step!.detail!, /only rows, and no tables/)
    assert.match(run.summary!, /^Backed up 505 rows into /)
    assert.equal(backup.verification, 'intact')

    assert.equal((await intoNew(backup, 'rows')).body.error?.code, 'only-rows')
    assert.equal((await into('replace', backup, shop, 'parts')).body.error?.code, 'only-rows')
    assert.equal((await into('add', structure.backup, shop, 'parts')).body.error?.code, 'has-tables')
    assert.equal((await into('add', backup, shop, 'part')).body.error?.code, 'confirm-name')

    // Together with the structure it is the whole database again.
    const built = await client.finished(await intoNew(structure.backup, 'rows'))
    assert.equal(built.status, 'succeeded', why(built))
    const rows = await addDatabase('rows')
    const added = await client.finished(await into('add', backup, rows, 'rows', { safetyBackup: true }))
    assert.equal(added.status, 'succeeded', why(added))
    assert.equal(
      added.summary,
      'Added 505 rows to “rows”. The contents from before are in the list of backups.',
    )
    // pg_dump leaves the materialized views to whoever adds the rows.
    await pg.sql('REFRESH MATERIALIZED VIEW sales.totals;', 'rows')
    assert.equal(await pg.sql(FINGERPRINT, 'rows'), original)

    // Some of the rows are gone. The others are in the way, and then nothing may be added.
    await pg.sql('DELETE FROM sales.orders WHERE id > 10;', 'rows')
    const twice = await client.finished(await into('add', backup, rows, 'rows'))
    assert.equal(twice.error?.code, 'rows-exist', why(twice))
    assert.match(twice.log, /Nothing was changed: the whole restore was undone\./)
    assert.equal(await pg.sql('SELECT count(*) FROM sales.orders;', 'rows'), '10')

    await pg.sql('DROP TABLE public."User"; TRUNCATE public.customers CASCADE;', 'rows')
    const missing = await client.finished(await into('add', backup, rows, 'rows'))
    assert.equal(missing.error?.code, 'not-there', why(missing))
    assert.match(missing.error!.message, /“rows” does not have: relation "public\.User" does not exist/)
    assert.equal(await pg.sql('SELECT count(*) FROM public.customers;', 'rows'), '0')
    assert.equal((await client.delete(`/api/databases/${rows}`, { deleteBackups: true })).status, 200)
    await drop('rows')
  }
})

test('old rows next to newer ones do not make a number come twice', async () => {
  const down = `public."it's a \\ down"`
  await pg.createDatabase(
    'numbers',
    `SET ROLE app;
     CREATE TABLE public.people (id int GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY);
     CREATE SEQUENCE public.unused;
     CREATE SEQUENCE ${down} INCREMENT -1;
     INSERT INTO public.people SELECT nextval('public.people_id_seq') FROM generate_series(1, 100);`,
  )
  const id = await addDatabase('numbers')
  const next = async () => {
    const calls = ['public.people_id_seq', 'public.unused', down].map(
      (name) => `nextval('${name.replaceAll("'", "''")}')`,
    )
    return (await pg.sql(`SELECT ${calls.join(', ')};`, 'numbers')).split('|').map(Number)
  }
  for (const format of FORMATS) {
    const { backup } = await backUp({ format, contents: 'data' }, id)
    // Somebody empties the table by accident, and new rows come in before anybody notices.
    const [person = 0, unused = 0, low = 0] = await next()
    await pg.sql(`TRUNCATE public.people; INSERT INTO public.people VALUES (${person});`, 'numbers')
    const added = await client.finished(await into('add', backup, id, 'numbers'))
    assert.equal(added.status, 'succeeded', why(added))
    assert.equal(await pg.sql('SELECT count(*) FROM public.people;', 'numbers'), '101')
    assert.deepEqual(await next(), [person + 1, unused + 1, low - 1])
    await pg.sql('DELETE FROM public.people WHERE id > 100;', 'numbers')
  }
})

test('stopping at the very end does not hide that the rows are there', async () => {
  // Every row of this table takes a tenth of a second to index, and again to analyze.
  await pg.createDatabase(
    'late',
    `SET ROLE app;
     CREATE FUNCTION slow(int) RETURNS int LANGUAGE plpgsql IMMUTABLE AS
       $$ BEGIN PERFORM pg_sleep(0.1); RETURN $1; END $$;
     CREATE TABLE numbers AS SELECT generate_series(1, 15) AS id;
     CREATE INDEX ON numbers (slow(id));`,
  )
  const id = await addDatabase('late')
  const { backup } = await backUp({ contents: 'data' }, id)
  await pg.sql('TRUNCATE public.numbers;', 'late')
  const started = await into('add', backup, id, 'late')
  while ((await pg.sql('SELECT count(*) FROM public.numbers;', 'late')) === '0') await sleep(50)
  assert.equal((await client.post(`/api/runs/${started.body.id}/cancel`)).status, 200)
  const run = await client.finished(started)
  assert.equal(run.status, 'warning', why(run))
  assert.equal(run.summary, 'This was stopped when the new rows were already in place.')
})

test('files from elsewhere are judged by what is in them', async () => {
  const dir = makeFolder()
  const folder = join(dir, 'backups', 'shop')
  mkdirSync(folder, { recursive: true })
  const table = (name: string, columns: string, rows: string) =>
    `--\n-- Name: ${name}; Type: TABLE; Schema: public; Owner: gone\n--\n\nCREATE TABLE public.${name} (${columns});\n\n\n` +
    `ALTER TABLE public.${name} OWNER TO gone;\n\n--\n-- Data for Name: ${name}; Type: TABLE DATA; Schema: public; Owner: gone\n--\n\n` +
    `COPY public.${name} (id) FROM stdin;\n${rows}\\.\n\n\n`
  const file = (name: string, body: string, top = '') =>
    writeFileSync(
      join(folder, name),
      `${top}--\n-- PostgreSQL database dump\n--\n\nSET client_min_messages = warning;\n\n${body}--\n-- PostgreSQL database dump complete\n--\n\n`,
    )
  file('good.sql', table('a', 'id int', '1\n2\n') + table('b', 'id int', '3\n'))
  file('wrong.sql', table('a', 'id int', '1\nsix\n') + table('b', 'id int', '3\n'))
  const navicatTop = '/*\n Navicat Premium Data Transfer\n*/\n\n\n'
  file('navicat.sql', table('a', 'id int', '1\n'), navicatTop)
  file('navicat-lost.sql', table('a', 'id int', '1\n') + table('b', 'id int, is_in gone', ''), navicatTop)

  const other = await startTestApp({ dir, toolbox: pg.toolbox })
  try {
    const visitor = await other.signedIn()
    const databaseId = await addDatabase('parts', visitor)
    const backups = await items<Backup>(visitor.get('/api/backups'))
    const start = async (name: string, action: 'verify' | 'restore') => {
      const { id } = backups.find((backup) => backup.filename === name)!
      const input =
        action === 'verify'
          ? { testRestore: true }
          : { mode: 'new', databaseId, dbname: 'elsewhere', ownership: true }
      const run = await visitor.finished(await visitor.post(`/api/backups/${id}/${action}`, input))
      return { run, backup: (await visitor.get<Backup>(`/api/backups/${id}`)).body }
    }

    // Its owner does not exist here. That is worth a note, not a warning.
    const good = await start('good.sql', 'restore')
    assert.equal(good.run.status, 'succeeded', why(good.run))
    assert.match(good.run.steps.at(-1)!.detail!, /Skipped 2 statements about the user gone\./)
    assert.equal(
      await pg.sql('SELECT (SELECT count(*) FROM public.a), (SELECT count(*) FROM public.b);', 'elsewhere'),
      '2|1',
    )
    await drop('elsewhere')

    // psql carries on after an error and then says that all is well.
    const wrong = await start('wrong.sql', 'restore')
    assert.equal(wrong.run.status, 'failed', why(wrong.run))
    assert.equal(wrong.run.error?.message, 'invalid input syntax for type integer: "six"')
    assert.equal(await exists('elsewhere'), false)
    assert.equal((await start('wrong.sql', 'verify')).backup.verification, 'failed')

    // It restores without an error. Whether version 1 changed something in it, nobody can tell.
    const navicat = await start('navicat.sql', 'verify')
    assert.equal(navicat.run.status, 'warning', why(navicat.run))
    assert.equal(navicat.run.steps.find(({ key }) => key === 'test')?.status, 'skipped')
    assert.equal(navicat.backup.verification, 'failed')
    const restored = await start('navicat.sql', 'restore')
    assert.equal(restored.run.status, 'warning', why(restored.run))
    assert.match(restored.run.summary!, /Navicat style, which could change data without an error/)
    assert.equal(await pg.sql('SELECT count(*) FROM public.a;', 'elsewhere'), '1')
    await drop('elsewhere')
    const lost = await start('navicat-lost.sql', 'restore')
    assert.equal(lost.run.error?.code, 'parts-missing', why(lost.run))
    assert.match(lost.run.error!.hint!, /use another backup/)
  } finally {
    await other.stop()
  }
})
