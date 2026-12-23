import { copyFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DEFAULT_DUMP_OPTIONS } from '../../shared/options.ts'
import { RETENTION_PRESETS } from '../../shared/retention.ts'
import type { Backup, Database, Run, RunStep, Schedule } from '../../shared/types.ts'
import type { Client, TestApp } from './app.ts'
import type { TestPostgres } from './postgres.ts'

const DAY = 86_400_000

const SHOP = `
  SET ROLE app;
  CREATE TABLE customers (id int PRIMARY KEY, name text NOT NULL, email text);
  INSERT INTO customers SELECT n, 'Customer ' || n, 'c' || n || '@example.com' FROM generate_series(1, 2500) n;
  CREATE TABLE orders (id int PRIMARY KEY, customer_id int REFERENCES customers (id), total numeric(10, 2));
  INSERT INTO orders SELECT n, 1 + n % 2500, n * 1.07 FROM generate_series(1, 20000) n;
  CREATE TABLE events (id int PRIMARY KEY, kind text, at timestamptz DEFAULT now());
  INSERT INTO events SELECT n, 'visit' FROM generate_series(1, 30000) n;
  RESET ROLE;`

interface Plan {
  name: string
  dbname: string
  schedule?: { name: string; cron: string; testRestore: boolean }
  /** What happened on each of the last days, oldest first. g: good, w: warning, f: failed, -: nothing. */
  days: string
  sizeBytes: number
}

const PLANS: Plan[] = [
  {
    name: 'Shop',
    dbname: 'shop',
    schedule: { name: 'Every night', cron: '0 3 * * *', testRestore: true },
    days: 'ggggggggggfggggggggggggggggggg',
    sizeBytes: 24_300_000,
  },
  {
    name: 'Customer portal',
    dbname: 'portal',
    schedule: { name: 'Every night', cron: '30 2 * * *', testRestore: false },
    days: '------gggggggggggggggggggggwgw',
    sizeBytes: 182_000_000,
  },
  {
    name: 'Analytics',
    dbname: 'analytics',
    schedule: { name: 'Every 6 hours', cron: '15 */6 * * *', testRestore: false },
    days: 'gggggggggggggggggggggggggggfff',
    sizeBytes: 2_940_000_000,
  },
  { name: 'Old wiki', dbname: 'wiki', days: '------------------------------', sizeBytes: 0 },
]

/** Fills an app with four databases in different states and a month of history, to look at and to test with. */
export async function fillDemo(app: TestApp, postgres: TestPostgres): Promise<Client> {
  const client = await app.signedIn()
  for (const plan of PLANS) {
    const target = await postgres.createDatabase(plan.dbname, SHOP)
    const { body: database } = await client.post<Database>('/api/databases', {
      ...target,
      name: plan.name,
      sslRootCert: undefined,
    })
    if (!plan.schedule) continue
    const { body: schedule } = await client.post<Schedule>('/api/schedules', {
      databaseId: database.id,
      timezone: 'UTC',
      enabled: true,
      options: DEFAULT_DUMP_OPTIONS,
      retention: RETENTION_PRESETS.month,
      offsite: false,
      heartbeatUrl: null,
      ...plan.schedule,
    })
    const run = await client.finished(await client.post(`/api/schedules/${schedule.id}/run`))
    const { body: backup } = await client.get<Backup>(`/api/backups/${run.backupId}`)
    addHistory(app, plan, backup)
  }
  return client
}

const STEPS: RunStep['key'][] = ['connect', 'dump', 'check', 'clean']

function addHistory(app: TestApp, plan: Plan, real: Backup): void {
  const { backups, db, runs, config } = app.services
  const today = new Date()
  today.setUTCHours(3, 0, 12, 0)
  const source = backups.file(backups.require(real.id))
  ;[...plan.days].forEach((kind, index) => {
    if (kind === '-') return
    const at = today.getTime() - (plan.days.length - 1 - index) * DAY
    // The last day keeps the real run, unless something should have gone wrong on it.
    if (at > Date.now() || (index === plan.days.length - 1 && kind === 'g')) return
    const failed = kind === 'f'
    const growth = 0.86 + index * 0.005 + ((index * 7) % 5) * 0.002
    const sizeBytes = Math.round(plan.sizeBytes * growth)
    const id = `run_demo_${plan.dbname}_${index}`
    const backupId = `bak_demo_${plan.dbname}_${index}`
    const row = backups.require(real.id)
    db.insert('runs', {
      ...runs.require(real.runId ?? ''),
      id,
      trigger: failed && index === plan.days.length - 1 ? 'retry' : 'schedule',
      actor: null,
      status: failed ? 'failed' : kind === 'w' ? 'warning' : 'succeeded',
      backup_id: failed ? null : backupId,
      steps: JSON.stringify(
        STEPS.map((key, step) => ({
          key,
          status: failed ? (step === 0 ? 'failed' : 'pending') : 'done',
          ...(failed && step > 0 ? {} : { startedAt: at + step * 1000, finishedAt: at + (step + 1) * 1000 }),
        })),
      ),
      summary: failed
        ? null
        : kind === 'w'
          ? 'This backup is much smaller than the one before: 61.4 MB instead of 178 MB.'
          : 'Backed up 3 tables with 52,500 rows.',
      error: failed
        ? JSON.stringify({
            code: 'refused',
            message: 'Nothing accepts connections at 10.0.4.17:5432.',
            hint: 'Check the host and port, and that PostgreSQL is running and listens on that address (listen_addresses).',
          } satisfies Run['error'])
        : null,
      ...(failed
        ? {
            log: '03:00:12  Connecting to 10.0.4.17:5432.\n03:00:13  Nothing accepts connections at 10.0.4.17:5432.\n',
          }
        : {}),
      created_at: at,
      started_at: at,
      finished_at: at + (failed ? 1200 : 48_000 + index * 900),
    })
    if (failed) return
    const path = row.path.replace(/[^/]+$/, `demo_${index}.dump`)
    const file = join(config.backupDir, path)
    mkdirSync(dirname(file), { recursive: true })
    copyFileSync(source, file)
    db.insert('backups', {
      ...row,
      id: backupId,
      run_id: id,
      path,
      size_bytes: sizeBytes,
      pinned: index === 12 ? 1 : 0,
      note: index === 12 ? 'Before the move to the new payment provider' : null,
      created_at: at + 40_000,
      verified_at: at + 45_000,
    })
  })
  // The real run was made a moment ago. For a database that is failing it has to be older than the failures.
  if (plan.days.endsWith('f')) {
    db.run('DELETE FROM backups WHERE id = ?', real.id)
    db.run('DELETE FROM runs WHERE id = ?', real.runId)
  }
}
