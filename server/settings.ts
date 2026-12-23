import { z } from 'zod'
import type { EncryptionSettings, NotificationSettings, OffsiteSettings } from '../shared/types.ts'
import type { Db } from './db/index.ts'
import type { SecretBox } from './lib/crypto.ts'

const storedEmail = z.object({
  enabled: z.boolean().default(false),
  host: z.string().default(''),
  port: z.number().default(587),
  security: z.enum(['tls', 'starttls', 'none']).default('starttls'),
  username: z.string().default(''),
  password: z.string().nullable().default(null),
  from: z.string().default(''),
  to: z.array(z.string()).default([]),
})

const storedNotifications = z.object({
  email: storedEmail.prefault({}),
  webhook: z
    .object({
      enabled: z.boolean().default(false),
      url: z.string().nullable().default(null),
      style: z.enum(['slack', 'discord', 'json']).default('slack'),
    })
    .prefault({}),
  onSuccess: z.boolean().default(false),
})
export type StoredNotifications = z.infer<typeof storedNotifications>

const storedOffsite = z.object({
  enabled: z.boolean().default(false),
  endpoint: z.string().default(''),
  region: z.string().default('auto'),
  bucket: z.string().default(''),
  prefix: z.string().default(''),
  accessKeyId: z.string().default(''),
  secretAccessKey: z.string().nullable().default(null),
  mirrorDeletes: z.boolean().default(true),
})
export type StoredOffsite = z.infer<typeof storedOffsite>

const storedEncryption = z.object({
  enabled: z.boolean().default(false),
  recipient: z.string().nullable().default(null),
  /** The private key that belongs to the recipient. */
  identity: z.string().nullable().default(null),
  /** Keys that were used before. They only open old backups. */
  olderIdentities: z.array(z.string()).default([]),
  keySaved: z.boolean().default(false),
})
export type StoredEncryption = z.infer<typeof storedEncryption>

const SCHEMAS = {
  notifications: storedNotifications,
  offsite: storedOffsite,
  encryption: storedEncryption,
}
type Key = keyof typeof SCHEMAS
type Stored = { notifications: StoredNotifications; offsite: StoredOffsite; encryption: StoredEncryption }

/** Settings as sealed JSON: each group is encrypted as a whole, because most of them hold a secret. */
export class Settings {
  readonly #db: Db
  readonly #box: SecretBox

  constructor(db: Db, box: SecretBox) {
    this.#db = db
    this.#box = box
  }

  get<K extends Key>(key: K): Stored[K] {
    const row = this.#db.get<{ value: string }>('SELECT value FROM settings WHERE key = ?', key)
    return SCHEMAS[key].parse(
      row ? JSON.parse(this.#box.open(row.value, `settings:${key}`)) : {},
    ) as Stored[K]
  }

  set<K extends Key>(key: K, value: Stored[K]): void {
    this.setText(key, this.#box.seal(JSON.stringify(value), `settings:${key}`))
  }

  getText(key: string): string | undefined {
    return this.#db.get<{ value: string }>('SELECT value FROM settings WHERE key = ?', key)?.value
  }

  setText(key: string, value: string): void {
    this.#db.run(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
      key,
      value,
    )
  }

  removeText(key: string): void {
    this.#db.run('DELETE FROM settings WHERE key = ?', key)
  }

  /** Every key that can open a backup, one per line, or null when there is none. */
  identities(): string | null {
    const { identity, olderIdentities } = this.get('encryption')
    return [identity, ...olderIdentities].filter(Boolean).join('\n') || null
  }

  // What the browser may see: whether a secret is set, never the secret itself.

  publicNotifications(): NotificationSettings {
    const { email, webhook, onSuccess } = this.get('notifications')
    const { password, ...rest } = email
    return {
      email: { ...rest, hasPassword: password !== null },
      webhook: {
        enabled: webhook.enabled,
        style: webhook.style,
        hasUrl: webhook.url !== null,
        hostname: webhook.url ? new URL(webhook.url).hostname : null,
      },
      onSuccess,
    }
  }

  publicOffsite(): OffsiteSettings {
    const { secretAccessKey, ...rest } = this.get('offsite')
    return { ...rest, hasSecret: secretAccessKey !== null }
  }

  publicEncryption(): EncryptionSettings {
    const { enabled, recipient, keySaved } = this.get('encryption')
    return { enabled, recipient, keySaved }
  }
}
