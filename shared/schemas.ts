import { z } from 'zod'
import { COMPRESSIONS, FORMATS, SSL_MODES } from './options.ts'
import { passwordProblem } from './password.ts'

/**
 * Everything the browser may send. The rules exist only here, on the server's
 * side: the forms show the messages of a refused request at the right field.
 */

const CONTROL = /[\p{Cc}]/u

const line = (label: string, max: number) =>
  z
    .string()
    .trim()
    .min(1, `${label} is required.`)
    .max(max, `${label} can have at most ${max} characters.`)
    .refine((value) => !CONTROL.test(value), `${label} contains characters that are not allowed.`)

const secret = z
  .string()
  .max(4000, 'This is too long.')
  .refine((value) => !value.includes('\0'), 'This contains a character that is not allowed.')

const newPassword = secret.superRefine((value, context) => {
  const message = passwordProblem(value)
  if (message) context.addIssue({ code: 'custom', message })
})

const count = (max: number) =>
  z
    .number({ error: 'Enter a number.' })
    .int('Enter a whole number.')
    .min(0, 'This cannot be less than 0.')
    .max(max, `This can be at most ${max.toLocaleString('en')}.`)

const port = z
  .number({ error: 'Enter the port as a number.' })
  .int('Enter the port as a whole number.')
  .min(1, 'A port is between 1 and 65535.')
  .max(65535, 'A port is between 1 and 65535.')

const httpUrl = z
  .url({ protocol: /^https?$/, error: 'Enter a full address that starts with https:// or http://.' })
  .max(2000)

// ── Account ──────────────────────────────────────────────────────────────────

export const setupInput = z.object({
  code: line('The setup code', 80),
  username: line('The username', 60),
  password: newPassword,
})
export const loginInput = z.object({ username: line('The username', 60), password: secret })
export const secondFactorInput = z.object({ code: line('The code', 40) })
export const confirmInput = z.object({ password: secret })
export const passwordInput = z.object({ current: secret, next: newPassword })

// ── Databases ────────────────────────────────────────────────────────────────

export const databaseInput = z.object({
  name: line('A name', 80),
  host: line('The host', 255).refine((value) => !/\s/.test(value), 'A host has no spaces in it.'),
  port,
  dbname: line('The database', 255),
  username: line('The user', 255),
  /** Left out: keep the saved password. Empty: connect without one. */
  password: secret.optional(),
  sslMode: z.enum(SSL_MODES),
  /** Left out: keep the saved certificate. Empty: remove it. */
  sslRootCert: z
    .string()
    .max(200_000)
    .refine((value) => value.trim() === '' || value.includes('-----BEGIN CERTIFICATE-----'), {
      error: 'Paste the certificate in PEM format, starting with -----BEGIN CERTIFICATE-----.',
    })
    .optional(),
})
export type DatabaseInput = z.infer<typeof databaseInput>

export const connectionTestInput = databaseInput.omit({ name: true }).extend({
  /** Use the saved password and certificate of this database when they are left out. */
  id: z.string().max(40).optional(),
})

export const databaseDeleteInput = z.object({ deleteBackups: z.boolean() })

// ── What a backup contains ───────────────────────────────────────────────────

const nameList = z.array(line('A name', 300)).max(500)

export const dumpOptions = z
  .object({
    /** custom: compact, can be restored selectively. plain: a readable .sql file. */
    format: z.enum(FORMATS),
    compression: z.enum(COMPRESSIONS),
    contents: z.enum(['all', 'schema', 'data']),
    /** Exact schema names. Empty means every schema. */
    includeSchemas: nameList,
    excludeSchemas: nameList,
    /** "schema.table" names whose rows are left out; the empty table is kept. */
    excludeTableData: nameList,
    /** Keep owners and access rights. Off makes a backup easier to restore elsewhere. */
    ownership: z.boolean(),
    /** plain only: one INSERT per row with column names, and DROP statements first. */
    portable: z.boolean(),
  })
  .refine((value) => !(value.portable && value.format !== 'plain'), {
    path: ['portable'],
    error: 'Portable SQL is only available for SQL files.',
  })
  .refine((value) => !(value.format === 'plain' && value.compression === 'zstd'), {
    path: ['compression'],
    error: 'SQL files can be compressed with gzip only.',
  })
export type DumpOptions = z.infer<typeof dumpOptions>

export const backupNowInput = z.object({
  options: dumpOptions,
  testRestore: z.boolean(),
  offsite: z.boolean(),
  note: z.string().trim().max(500).optional(),
})

// ── Schedules ────────────────────────────────────────────────────────────────

export const retentionPolicy = z.object({
  keepLast: count(10_000),
  keepDays: count(36_500),
  daily: count(3660),
  weekly: count(520),
  monthly: count(600),
})
export type RetentionPolicy = z.infer<typeof retentionPolicy>

export const scheduleInput = z.object({
  databaseId: z.string().max(40),
  name: line('A name', 80),
  cron: line('The schedule', 120),
  timezone: line('The time zone', 80),
  enabled: z.boolean(),
  options: dumpOptions,
  retention: retentionPolicy,
  testRestore: z.boolean(),
  offsite: z.boolean(),
  /** Called after every good backup, so that an outside monitor notices when this app stops. */
  heartbeatUrl: httpUrl.nullable(),
})
export type ScheduleInput = z.infer<typeof scheduleInput>

export const scheduleToggleInput = z.object({ enabled: z.boolean() })

// ── Backups ──────────────────────────────────────────────────────────────────

export const backupPatch = z.object({
  pinned: z.boolean().optional(),
  note: z.string().trim().max(500).nullable().optional(),
})

export const verifyInput = z.object({ testRestore: z.boolean() })

export const restoreInput = z.discriminatedUnion('mode', [
  z.object({
    mode: z.literal('new'),
    databaseId: z.string().max(40),
    /** The database that will be created on that server. */
    dbname: line('The new database name', 63),
    /**
     * Also restore owners, access rights and tablespaces. The server must have
     * the same users. SQL files always restore what they contain.
     */
    ownership: z.boolean(),
  }),
  z.object({
    mode: z.literal('replace'),
    databaseId: z.string().max(40),
    /** Must repeat the database name, so nobody overwrites one by accident. */
    confirm: z.string().max(255),
    ownership: z.boolean(),
    /** Back up the current contents first. */
    safetyBackup: z.boolean(),
  }),
  z.object({
    /** For a backup with only rows, which go into tables that exist already. */
    mode: z.literal('add'),
    databaseId: z.string().max(40),
    confirm: z.string().max(255),
    safetyBackup: z.boolean(),
  }),
])
export type RestoreInput = z.infer<typeof restoreInput>

// ── Settings ─────────────────────────────────────────────────────────────────

export const emailInput = z.object({
  enabled: z.boolean(),
  host: z.string().trim().max(255),
  port,
  /** tls: encrypted from the start (465). starttls: upgraded, required (587). none: plain text. */
  security: z.enum(['tls', 'starttls', 'none']),
  username: z.string().trim().max(255),
  password: secret.optional(),
  from: z.string().trim().max(255),
  to: z.array(z.email('This is not an e-mail address.')).max(20),
})

export const webhookInput = z.object({
  enabled: z.boolean(),
  /** Left out: keep the saved address. It is treated as a secret, as Slack and Discord advise. */
  url: httpUrl.optional(),
  style: z.enum(['slack', 'discord', 'json']),
})

export const notificationInput = z.object({
  email: emailInput,
  webhook: webhookInput,
  /** Also send a message after every good backup. */
  onSuccess: z.boolean(),
})
export type NotificationInput = z.infer<typeof notificationInput>

export const offsiteInput = z.object({
  enabled: z.boolean(),
  endpoint: httpUrl,
  region: line('The region', 60),
  bucket: line('The bucket', 255).refine((value) => /^[\w.-]+$/.test(value), 'This is not a bucket name.'),
  prefix: z
    .string()
    .trim()
    .max(300)
    .refine((value) => /^[\w./=-]*$/.test(value) && !value.includes('..'), {
      error: 'Use only letters, digits, dots, dashes and slashes.',
    }),
  accessKeyId: line('The access key', 255),
  secretAccessKey: secret.optional(),
  /** Remove the off-site copy when the local backup is deleted. */
  mirrorDeletes: z.boolean(),
})
export type OffsiteInput = z.infer<typeof offsiteInput>

export const encryptionInput = z.object({ enabled: z.boolean() })

/** A recovery key that was saved earlier, to open the backups of a server that was lost. */
export const recoveryKeyInput = z.object({ key: line('The recovery key', 10_000) })

export const backupDeleteInput = z.object({
  /** Also delete the off-site copy. */
  offsite: z.boolean(),
})
