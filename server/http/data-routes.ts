import { basename } from 'node:path'
import { Hono } from 'hono'
import {
  backupDeleteInput,
  backupNowInput,
  backupPatch,
  connectionTestInput,
  databaseDeleteInput,
  databaseInput,
  restoreInput,
  scheduleInput,
  scheduleToggleInput,
  verifyInput,
} from '../../shared/schemas.ts'
import { validTimezone } from '../config.ts'
import { type BackupRow, toBackup } from '../data/backups.ts'
import { noticeReturnedFile } from '../data/find-files.ts'
import { toRun } from '../data/runs.ts'
import { busyBackups, deleteBackup } from '../jobs/clean-up.ts'
import { markImportRead } from '../legacy/import.ts'
import { AppError } from '../lib/errors.ts'
import { buildOverview, listDatabases, toDatabase, toSchedule } from '../overview.ts'
import { type PgTarget, pgEnv } from '../pg/connection.ts'
import { contextOf, explain } from '../pg/errors.ts'
import { inspect } from '../pg/probe.ts'
import { sendBackup } from './download.ts'
import {
  type AppEnv,
  type Ctx,
  clientIp,
  type Deps,
  paging,
  param,
  readBody,
  requireConfirmed,
} from './request.ts'

/** Databases, schedules, backups and runs. */
export function dataRoutes({ services, runner }: Deps): Hono<AppEnv> {
  const { audit, backups, bus, config, databases, runs, schedules, settings, toolbox } = services
  const routes = new Hono<AppEnv>()
  const actor = (c: Ctx) => c.get('user').username
  const note = (c: Ctx, action: string, target?: string, detail?: string) =>
    audit.add({ actor: actor(c), action, target, detail, ip: clientIp(c, config.trustProxy) })

  /** Days begin and end where the visitor is, which is often not where the server is. */
  const zone = (c: Ctx) => validTimezone(c.req.query('tz')) ?? config.timezone

  routes.get('/overview', async (c) =>
    c.json(
      await buildOverview(services, { timezone: zone(c), twoFactor: c.get('user').totp_secret !== null }),
    ),
  )

  routes.delete('/overview/imported', (c) => {
    markImportRead(services)
    return c.json({ ok: true })
  })

  // ── Databases ────────────────────────────────────────────────────────────

  /** Connects and looks around. A failure is explained in the same words as in a failed backup. */
  const look = async (c: Ctx, target: PgTarget) => {
    try {
      return await inspect(toolbox, pgEnv(target, config.dataDir), target.username, c.req.raw.signal)
    } catch (error) {
      const { code, message, hint } = explain(error, contextOf(target))
      throw new AppError(422, code, message, { hint, cause: error })
    }
  }

  routes.get('/databases', (c) => c.json(listDatabases(services, zone(c))))

  routes.post('/databases', async (c) => {
    const row = databases.create(await readBody(c, databaseInput))
    note(c, 'database.created', row.name, `${row.host}:${row.port}/${row.dbname}`)
    bus.emit({ type: 'changed', topics: ['databases'] })
    return c.json(toDatabase(services, row, zone(c)), 201)
  })

  routes.post('/databases/test', async (c) => {
    const { id, ...input } = await readBody(c, connectionTestInput)
    return c.json(await look(c, databases.targetFromForm(input, id)))
  })

  routes.get('/databases/:id', (c) =>
    c.json(toDatabase(services, databases.require(param(c, 'id')), zone(c))),
  )

  routes.get('/databases/:id/inspect', async (c) => {
    const row = databases.require(param(c, 'id'))
    const found = await look(c, databases.target(row))
    databases.remember(row.id, found.serverVersion, found.sizeBytes)
    return c.json(found)
  })

  routes.put('/databases/:id', async (c) => {
    const row = databases.update(param(c, 'id'), await readBody(c, databaseInput))
    note(c, 'database.changed', row.name, `${row.host}:${row.port}/${row.dbname}`)
    bus.emit({ type: 'changed', topics: ['databases', 'schedules'] })
    return c.json(toDatabase(services, row, zone(c)))
  })

  routes.delete('/databases/:id', async (c) => {
    const row = databases.require(param(c, 'id'))
    const { deleteBackups } = await readBody(c, databaseDeleteInput)
    if (deleteBackups) requireConfirmed(c, services)
    if (runs.active().some((run) => run.database_id === row.id)) {
      throw new AppError(
        409,
        'busy',
        'Something is still running for this database. Wait for it, or stop it first.',
      )
    }
    if (deleteBackups) {
      const all = backups.forDatabase(row.id)
      // Anything that stands in the way has to come up before the first file is gone.
      all.forEach(notBusy)
      if (!services.offsite() && all.some((backup) => backup.offsite_key)) {
        throw new AppError(
          409,
          'offsite-off',
          'Some of its backups have a copy in the off-site storage, which is switched off.',
          { hint: 'Switch it on again first, or remove the database and keep its backups.' },
        )
      }
      for (const backup of all) await deleteBackup(services, backup, { offsite: true })
    }
    databases.remove(row.id)
    note(c, 'database.deleted', row.name, deleteBackups ? 'with all its backups' : 'its backups were kept')
    bus.emit({ type: 'changed', topics: ['databases', 'schedules', 'backups'] })
    return c.json({ ok: true })
  })

  routes.post('/databases/:id/backup', async (c) => {
    const row = databases.require(param(c, 'id'))
    const input = await readBody(c, backupNowInput)
    const run = runner.backup(row, { ...input, note: input.note || null }, actor(c))
    note(c, 'backup.started', row.name)
    return c.json(toRun(run), 202)
  })

  // ── Schedules ────────────────────────────────────────────────────────────

  routes.get('/schedules', (c) => {
    const databaseId = c.req.query('database')
    const rows = databaseId ? schedules.forDatabase(databaseId) : schedules.list()
    return c.json(rows.map((row) => toSchedule(services, row)))
  })

  routes.post('/schedules', async (c) => {
    const input = await readBody(c, scheduleInput)
    databases.require(input.databaseId)
    const row = schedules.create(input)
    note(c, 'schedule.created', `${row.database_name}: ${row.name}`)
    bus.emit({ type: 'changed', topics: ['schedules', 'databases'] })
    return c.json(toSchedule(services, row), 201)
  })

  routes.put('/schedules/:id', async (c) => {
    const input = await readBody(c, scheduleInput)
    databases.require(input.databaseId)
    const row = schedules.update(param(c, 'id'), input)
    note(c, 'schedule.changed', `${row.database_name}: ${row.name}`)
    bus.emit({ type: 'changed', topics: ['schedules', 'databases'] })
    return c.json(toSchedule(services, row))
  })

  routes.delete('/schedules/:id', (c) => {
    const row = schedules.require(param(c, 'id'))
    schedules.remove(row.id)
    note(c, 'schedule.deleted', `${row.database_name}: ${row.name}`)
    bus.emit({ type: 'changed', topics: ['schedules', 'databases', 'backups'] })
    return c.json({ ok: true })
  })

  routes.post('/schedules/:id/toggle', async (c) => {
    const { enabled } = await readBody(c, scheduleToggleInput)
    const row = schedules.setEnabled(param(c, 'id'), enabled)
    note(c, enabled ? 'schedule.on' : 'schedule.off', `${row.database_name}: ${row.name}`)
    bus.emit({ type: 'changed', topics: ['schedules', 'databases'] })
    return c.json(toSchedule(services, row))
  })

  routes.post('/schedules/:id/run', (c) => {
    const row = schedules.require(param(c, 'id'))
    if (runs.isBusy(row.id)) throw new AppError(409, 'busy', 'This backup is already running.')
    const run = runner.scheduledBackup(row, 'manual', actor(c))
    note(c, 'backup.started', `${row.database_name}: ${row.name}`)
    return c.json(toRun(run), 202)
  })

  // ── Backups ──────────────────────────────────────────────────────────────

  routes.get('/backups', (c) =>
    c.json(
      backups.list({
        ...paging(c),
        databaseId: c.req.query('database') || undefined,
        search: c.req.query('search')?.trim() || undefined,
      }),
    ),
  )

  routes.get('/backups/:id', (c) =>
    c.json(toBackup(noticeReturnedFile(backups, backups.require(param(c, 'id'))))),
  )

  routes.patch('/backups/:id', async (c) => {
    const row = backups.require(param(c, 'id'))
    const { pinned, note: text } = await readBody(c, backupPatch)
    backups.update(row.id, {
      ...(pinned === undefined ? {} : { pinned: pinned ? 1 : 0 }),
      ...(text === undefined ? {} : { note: text || null }),
    })
    if (pinned !== undefined) note(c, pinned ? 'backup.kept' : 'backup.released', basename(row.path))
    bus.emit({ type: 'changed', topics: ['backups'] })
    return c.json(toBackup(backups.require(row.id)))
  })

  const notBusy = (row: BackupRow) => {
    if (busyBackups(services).has(row.id)) {
      throw new AppError(409, 'busy', 'This backup is being used right now. Wait until that has finished.')
    }
  }

  routes.delete('/backups/:id', async (c) => {
    const row = backups.require(param(c, 'id'))
    const { offsite } = await readBody(c, backupDeleteInput)
    notBusy(row)
    await deleteBackup(services, row, { offsite })
    note(
      c,
      'backup.deleted',
      basename(row.path),
      row.offsite_key && !offsite ? 'the off-site copy was kept' : undefined,
    )
    bus.emit({ type: 'changed', topics: ['backups', 'databases'] })
    return c.json({ ok: true })
  })

  routes.get('/backups/:id/download', async (c) => {
    const row = backups.require(param(c, 'id'))
    const response = await sendBackup(c, services, row, c.req.query('as') === 'stored')
    // A download manager fetches one file in many pieces; the first one is enough to note.
    if (c.req.method === 'GET' && !/^bytes=[1-9]/.test(c.req.header('range') ?? '')) {
      note(c, 'backup.downloaded', basename(row.path))
    }
    return response
  })

  routes.post('/backups/:id/verify', async (c) => {
    const row = backups.require(param(c, 'id'))
    const input = await readBody(c, verifyInput)
    notBusy(row)
    return c.json(toRun(runner.verify(row, input, actor(c))), 202)
  })

  routes.post('/backups/:id/offsite', (c) => {
    const row = backups.require(param(c, 'id'))
    notBusy(row)
    return c.json(toRun(runner.copy(row, actor(c))), 202)
  })

  routes.post('/backups/:id/restore', async (c) => {
    const row = backups.require(param(c, 'id'))
    const input = await readBody(c, restoreInput)
    if (input.mode !== 'new') requireConfirmed(c, services)
    const target = databases.require(input.databaseId)
    if (row.encrypted && !settings.identities()) {
      throw new AppError(409, 'no-key', 'This backup is encrypted, and its key is not on this server.', {
        hint: 'Add the recovery key under Settings, Encryption.',
      })
    }
    const run = runner.restore(row, input, actor(c))
    note(
      c,
      'restore.started',
      basename(row.path),
      input.mode === 'new'
        ? `into the new database ${input.dbname}`
        : `${input.mode === 'add' ? 'adds rows to' : 'replaces'} ${target.dbname} on ${target.host}`,
    )
    return c.json(toRun(run), 202)
  })

  // ── Runs ─────────────────────────────────────────────────────────────────

  routes.get('/runs', (c) => {
    const kind = c.req.query('kind')
    return c.json(
      runs.list({
        ...paging(c),
        databaseId: c.req.query('database') || undefined,
        scheduleId: c.req.query('schedule') || undefined,
        kind:
          kind === 'backup' || kind === 'verify' || kind === 'restore' || kind === 'copy' ? kind : undefined,
        status: c.req.query('status') === 'problem' ? 'problem' : undefined,
      }),
    )
  })

  routes.get('/runs/:id', (c) => c.json(runner.detail(param(c, 'id'))))

  routes.post('/runs/:id/cancel', (c) => {
    const row = runs.require(param(c, 'id'))
    runner.cancel(row.id, actor(c))
    note(c, 'run.cancelled', `${row.kind} of ${row.database_name}`)
    return c.json({ ok: true })
  })

  return routes
}
