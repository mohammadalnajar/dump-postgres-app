import assert from 'node:assert/strict'
import { createCipheriv, randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { Toolbox } from '../../server/pg/tools.ts'
import type { Backup, Database, ImportReport, Schedule } from '../../shared/types.ts'
import { items, makeFolder, startTestApp } from '../helpers/app.ts'

const KEY = randomBytes(32).toString('hex')

/** The way version 1 encrypted passwords. */
function encrypted(password: string) {
  const iv = randomBytes(16)
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(KEY, 'hex'), iv)
  const text = cipher.update(password, 'utf8', 'hex') + cipher.final('hex')
  return { iv: iv.toString('hex'), authTag: cipher.getAuthTag().toString('hex'), encrypted: text }
}

const job = (name: string, db: string, config = {}, more = {}) => ({
  id: randomBytes(4).toString('hex'),
  name,
  cronPattern: '0 2 * * *',
  enabled: true,
  runCount: 12,
  ...more,
  config: {
    host: 'db.example',
    port: '5433',
    db,
    user: 'app',
    encryptedPassword: encrypted(`secret of ${db}`),
    format: 'plain',
    outputStyle: 'standard',
    includeOwner: true,
    ...config,
  },
})

/** A data folder as version 1 left it. */
function makeVersion1(): { dir: string; jobs: string } {
  const dir = makeFolder()
  mkdirSync(join(dir, 'data'))
  mkdirSync(join(dir, 'backups'))
  const jobs = JSON.stringify([
    job('nightly', 'app', {
      cleanup: { enabled: true, method: 'both', retentionDays: 7, retentionCount: 3 },
    }),
    job('weekly', 'app', { format: 'custom', onlySchema: 'sales' }, { cronPattern: '30 15 4 * * 0' }),
    job('nightly', 'app_staging', { outputStyle: 'navicat', includeOwner: false }),
    job(
      'odd one',
      'app',
      { user: 'other', format: 'tar', onlySchema: 'a*', extraArgs: '--jobs=4' },
      { enabled: false },
    ),
    job('broken', 'app', {}, { cronPattern: 'not a pattern' }),
    { name: 'no connection' },
  ])
  writeFileSync(join(dir, 'data', 'cron-jobs.json'), jobs)
  const file = (name: string, text: string) => writeFileSync(join(dir, 'backups', name), text)
  file('app_nightly_20261201_020000.sql', '-- one')
  file('app_nightly_20261202_020000.sql', '-- two')
  file('app_staging_nightly_20261202_020000.sql', '/*\n Navicat Premium Data Transfer\n*/')
  file('app_weekly_20261130_041530.dump', 'PGDMP')
  file('app_20261115_101112.sql', '-- by hand')
  file('app_nightly_20261203_020000.sql', '')
  file('something.txt', 'not a backup')
  return { dir, jobs }
}

test('jobs, passwords and files of version 1 are taken over', async () => {
  const { dir, jobs } = makeVersion1()
  let app = await startTestApp({ dir, toolbox: new Toolbox([]), env: { CRON_ENCRYPTION_KEY: KEY } })
  try {
    const client = await app.signedIn()
    const databases = (await client.get<Database[]>('/api/databases')).body
    // Two jobs for the same database share one connection now.
    assert.deepEqual(
      databases.map((db) => [db.name, db.username, db.port]),
      [
        ['app', 'app', 5433],
        ['app on db.example', 'other', 5433],
        ['app_staging', 'app', 5433],
      ],
    )
    const target = app.services.databases.target(app.services.databases.require(databases[2]!.id))
    assert.equal(target.password, 'secret of app_staging')
    assert.ok(!readFileSync(join(dir, 'data', 'app.db')).includes('secret of'))

    const schedules = (await client.get<Schedule[]>('/api/schedules')).body
    const named = (name: string, database = 'app') =>
      schedules.find((entry) => entry.name === name && entry.databaseName === database)!
    assert.equal(schedules.length, 4)
    assert.deepEqual(named('nightly').retention, {
      keepLast: 3,
      keepDays: 7,
      daily: 0,
      weekly: 0,
      monthly: 0,
    })
    assert.equal(named('weekly').cron, '15 4 * * 0')
    assert.deepEqual(named('weekly').options.includeSchemas, ['sales'])
    assert.equal(named('weekly').options.format, 'custom')
    assert.equal(named('nightly', 'app_staging').options.portable, true)
    assert.equal(named('odd one', 'app on db.example').enabled, false)

    const backups = await items<Backup>(client.get('/api/backups'))
    const facts = Object.fromEntries(
      backups.map((backup) => [
        backup.filename,
        [backup.databaseName, backup.scheduleName, backup.verification],
      ]),
    )
    assert.deepEqual(facts, {
      'app_nightly_20261201_020000.sql': ['app', 'nightly', 'unverified'],
      'app_nightly_20261202_020000.sql': ['app', 'nightly', 'unverified'],
      'app_nightly_20261203_020000.sql': ['app', 'nightly', 'failed'],
      'app_staging_nightly_20261202_020000.sql': ['app_staging', 'nightly', 'failed'],
      'app_weekly_20261130_041530.dump': ['app', 'weekly', 'unverified'],
      'app_20261115_101112.sql': ['app', null, 'unverified'],
    })
    const report = (await client.get('/api/overview')).body.imported as ImportReport
    assert.deepEqual([report.databases, report.schedules, report.backups], [3, 4, 6])
    const notes = report.notes.join('\n')
    for (const part of ['broken', 'no connection', 'Navicat', 'a\\*', '--jobs=4'])
      assert.match(notes, new RegExp(part))

    // The report is shown until someone has read it.
    await client.delete('/api/overview/imported')
    assert.equal((await client.get('/api/overview')).body.imported, null)

    // Nothing of version 1 was changed, and nothing is imported twice.
    assert.equal(readFileSync(join(dir, 'data', 'cron-jobs.json'), 'utf8'), jobs)
    for (const database of databases)
      await client.delete(`/api/databases/${database.id}`, { deleteBackups: false })
    app = await app.restart()
    assert.equal(app.services.databases.list().length, 0)
    assert.equal(app.services.backups.totals().count, 6)
  } finally {
    await app.stop()
  }
})

test('without the old key everything but the passwords is taken over', async () => {
  const { dir } = makeVersion1()
  const app = await startTestApp({
    dir,
    toolbox: new Toolbox([]),
    env: { CRON_ENCRYPTION_KEY: 'f'.repeat(64), AUTO_CLEAN_DAYS: '14' },
  })
  try {
    const client = await app.signedIn()
    const databases = (await client.get<Database[]>('/api/databases')).body
    assert.equal(databases.length, 3)
    assert.ok(databases.every((database) => !database.hasPassword))
    const { notes } = (await client.get('/api/overview')).body.imported as ImportReport
    assert.match(
      notes.join('\n'),
      /The password for “app” could not be read.* choose “Change” and enter it again/,
    )
    // The rule for all files is now a rule of every schedule that has none.
    assert.match(notes.join('\n'), /AUTO_CLEAN_DAYS .* keep the last 14 days/)
    const rules = (await client.get<Schedule[]>('/api/schedules')).body.map((schedule) => [
      schedule.name,
      schedule.retention.keepDays,
    ])
    assert.deepEqual(rules.toSorted(), [
      ['nightly', 14],
      ['nightly', 7],
      ['odd one', 14],
      ['weekly', 14],
    ])
  } finally {
    await app.stop()
  }
})
