import { Hono } from 'hono'
import {
  encryptionInput,
  type NotificationInput,
  notificationInput,
  type OffsiteInput,
  offsiteInput,
  recoveryKeyInput,
} from '../../shared/schemas.ts'
import type { SystemInfo } from '../../shared/types.ts'
import { AppError } from '../lib/errors.ts'
import { appVersion, inContainer } from '../lib/system.ts'
import type { Alert } from '../notify/notifier.ts'
import { findOffsiteBackups } from '../offsite/find.ts'
import { S3 } from '../offsite/s3.ts'
import { newIdentity, readIdentity } from '../pg/encryption.ts'
import { sandboxProblem } from '../pg/sandbox.ts'
import type { Services } from '../services.ts'
import type { StoredNotifications, StoredOffsite } from '../settings.ts'
import { type AppEnv, type Ctx, clientIp, type Deps, paging, readBody, requireConfirmed } from './request.ts'

export function settingsRoutes({ services }: Deps): Hono<AppEnv> {
  const { audit, backups, bus, config, notifier, settings, toolbox } = services
  const routes = new Hono<AppEnv>()
  const note = (c: Ctx, action: string, target?: string) =>
    audit.add({ actor: c.get('user').username, action, target, ip: clientIp(c, config.trustProxy) })
  const changed = () => bus.emit({ type: 'changed', topics: ['settings'] })

  routes.get('/settings', (c) =>
    c.json({
      notifications: settings.publicNotifications(),
      offsite: settings.publicOffsite(),
      encryption: settings.publicEncryption(),
    }),
  )

  // ── Notifications ────────────────────────────────────────────────────────

  routes.put('/settings/notifications', async (c) => {
    settings.set('notifications', mergeNotifications(services, await readBody(c, notificationInput)))
    settings.removeText('notification-problem')
    note(c, 'settings.changed', 'notifications')
    changed()
    return c.json(settings.publicNotifications())
  })

  /** Sends a message with the values from the form, before they are saved. */
  routes.post('/settings/notifications/test', async (c) => {
    const { email, webhook } = mergeNotifications(services, await readBody(c, notificationInput))
    if (!email.enabled && !webhook.enabled) {
      throw new AppError(422, 'nothing-on', 'Switch on e-mail or a webhook first.')
    }
    const alert: Alert = {
      event: 'test',
      title: 'Test message',
      body: ['Notifications work. You will hear from this app when a backup fails.'],
      path: '/',
    }
    if (email.enabled) await notifier.sendEmail(email, alert)
    if (webhook.enabled) await notifier.sendWebhook(webhook, alert)
    return c.json({ ok: true })
  })

  // ── Off-site copies ──────────────────────────────────────────────────────

  routes.put('/settings/offsite', async (c) => {
    const stored = mergeOffsite(services, await readBody(c, offsiteInput))
    // Off-site storage that has never worked would only be noticed on the day it is needed.
    if (stored.enabled) await connectTo(stored).test()
    settings.set('offsite', stored)
    note(c, 'settings.changed', 'off-site copies')
    changed()
    return c.json(settings.publicOffsite())
  })

  routes.post('/settings/offsite/test', async (c) => {
    const { canDelete } = await connectTo(mergeOffsite(services, await readBody(c, offsiteInput))).test()
    return c.json({ canDelete })
  })

  routes.post('/settings/offsite/find', async (c) => {
    const result = await findOffsiteBackups(services)
    note(c, 'offsite.searched', `${result.found} found`)
    bus.emit({ type: 'changed', topics: ['backups', 'databases'] })
    return c.json(result)
  })

  // ── Encryption ───────────────────────────────────────────────────────────

  routes.put('/settings/encryption', async (c) => {
    const { enabled } = await readBody(c, encryptionInput)
    const stored = settings.get('encryption')
    if (enabled && !stored.identity) Object.assign(stored, await newIdentity(), { keySaved: false })
    settings.set('encryption', { ...stored, enabled })
    note(c, enabled ? 'encryption.on' : 'encryption.off')
    changed()
    return c.json(settings.publicEncryption())
  })

  routes.post('/settings/encryption/key', (c) => {
    requireConfirmed(c, services)
    const { identity, recipient } = settings.get('encryption')
    if (!identity)
      throw new AppError(404, 'no-key', 'There is no recovery key yet. Switch on encryption first.')
    note(c, 'encryption.key-shown')
    return c.json({ identity, recipient })
  })

  routes.post('/settings/encryption/saved', (c) => {
    settings.set('encryption', { ...settings.get('encryption'), keySaved: true })
    changed()
    return c.json(settings.publicEncryption())
  })

  /** Takes over a key that was saved earlier, so that the backups of a lost server can be opened here. */
  routes.put('/settings/encryption/key', async (c) => {
    requireConfirmed(c, services)
    const key = await readIdentity((await readBody(c, recoveryKeyInput)).key)
    if (!key) {
      const message = 'This is not a recovery key. It starts with AGE-SECRET-KEY-.'
      throw new AppError(422, 'bad-key', message, { fields: { key: message } })
    }
    const stored = settings.get('encryption')
    const older = new Set([...stored.olderIdentities, ...(stored.identity ? [stored.identity] : [])])
    older.delete(key.identity)
    settings.set('encryption', { ...stored, ...key, olderIdentities: [...older], keySaved: true })
    note(c, 'encryption.key-added')
    changed()
    return c.json(settings.publicEncryption())
  })

  // ── About this installation ──────────────────────────────────────────────

  routes.get('/system', async (c) => {
    const reason = sandboxProblem(toolbox)
    return c.json({
      version: appVersion,
      node: process.versions.node,
      timezone: config.timezone,
      inContainer,
      backupDir: config.backupDir,
      disk: await backups.disk(),
      tools: toolbox.all.map(({ major, version, server }) => ({ major, version, server })),
      testRestore: { available: reason === null, reason, version: toolbox.sandbox?.version ?? null },
      trustProxy: config.trustProxy,
    } satisfies SystemInfo)
  })

  routes.get('/audit', (c) => {
    const { before, limit } = paging(c)
    return c.json(audit.list(Number(before) || null, limit))
  })

  return routes
}

const connectTo = (stored: StoredOffsite) =>
  new S3({ ...stored, secretAccessKey: stored.secretAccessKey ?? '' })

/**
 * Forms never receive saved secrets, so they leave out what has not changed. A
 * secret is only reused for the server it was entered for: otherwise someone at
 * an unlocked screen could have it sent to a server of their own.
 */
function mergeNotifications(services: Services, input: NotificationInput): StoredNotifications {
  const saved = services.settings.get('notifications')
  const sameServer = saved.email.host === input.email.host && saved.email.username === input.email.username
  if (input.email.password === undefined && saved.email.password && !sameServer) {
    throw secretAgain(
      'email.password',
      'Enter the password again, because the server or username has changed.',
    )
  }
  if (input.email.enabled) {
    if (!input.email.host) throw missing('email.host', 'The mail server is required.')
    if (!input.email.from) throw missing('email.from', 'The sender is required.')
    if (input.email.to.length === 0) throw missing('email.to', 'Enter at least one address.')
  }
  const url = input.webhook.url ?? saved.webhook.url
  if (input.webhook.enabled && !url) throw missing('webhook.url', 'The webhook address is required.')
  return {
    email: {
      ...input.email,
      password: input.email.password === undefined ? saved.email.password : input.email.password || null,
    },
    webhook: { ...input.webhook, url },
    onSuccess: input.onSuccess,
  }
}

function mergeOffsite(services: Services, input: OffsiteInput): StoredOffsite {
  const saved = services.settings.get('offsite')
  const same = saved.endpoint === input.endpoint && saved.accessKeyId === input.accessKeyId
  if (!input.secretAccessKey) {
    if (!saved.secretAccessKey) throw missing('secretAccessKey', 'The secret key is required.')
    if (!same)
      throw secretAgain(
        'secretAccessKey',
        'Enter the secret key again, because the endpoint or access key has changed.',
      )
  }
  return { ...input, secretAccessKey: input.secretAccessKey || saved.secretAccessKey }
}

const missing = (field: string, message: string) =>
  new AppError(422, 'invalid', message, { fields: { [field]: message } })
const secretAgain = (field: string, message: string) =>
  new AppError(422, 'secret-needed', message, { fields: { [field]: message } })
