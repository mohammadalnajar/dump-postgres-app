import type { SslMode } from './options.ts'
import type { DumpOptions, RetentionPolicy } from './schemas.ts'

/** What the server sends to the browser. All times are milliseconds since 1970. */

export type RunKind = 'backup' | 'verify' | 'restore' | 'copy'
export type RunStatus = 'queued' | 'running' | 'succeeded' | 'warning' | 'failed' | 'cancelled'
export type RunTrigger = 'manual' | 'schedule' | 'catch-up' | 'retry' | 'before-restore'

export type StepKey =
  'connect' | 'dump' | 'check' | 'test' | 'offsite' | 'clean' | 'fetch' | 'safety' | 'create' | 'restore'
export type StepStatus = 'pending' | 'running' | 'done' | 'warning' | 'failed' | 'skipped'

export interface RunStep {
  key: StepKey
  status: StepStatus
  /** One plain sentence with the result. */
  detail?: string
  startedAt?: number
  finishedAt?: number
}

export interface RunError {
  code: string
  message: string
  /** What to do about it. */
  hint?: string
}

export interface Run {
  id: string
  kind: RunKind
  status: RunStatus
  trigger: RunTrigger
  actor: string | null
  databaseId: string | null
  databaseName: string
  scheduleId: string | null
  scheduleName: string | null
  backupId: string | null
  steps: RunStep[]
  /** 0 to 1 for the current step, or null when it cannot be estimated. */
  progress: number | null
  summary: string | null
  error: RunError | null
  createdAt: number
  startedAt: number | null
  finishedAt: number | null
}

export interface RunDetail extends Run {
  log: string
  /** How many characters were written so far. Live lines say where they start, so none is missed. */
  logEnd: number
}

export type Verification = 'unverified' | 'intact' | 'restorable' | 'failed'

export interface VerificationDetail {
  message: string
  tables?: number
  rows?: number
  serverVersion?: string
  /** Statements that were skipped because they need something outside the backup, such as a role. */
  notes?: string[]
}

export interface BackupContents {
  tables: number
  rows: number | null
  extensions: string[]
  /** Exact selection that was made, for display. */
  options?: DumpOptions
}

export interface Backup {
  id: string
  databaseId: string | null
  databaseName: string
  scheduleId: string | null
  scheduleName: string | null
  runId: string | null
  /** Made by this app, taken over from version 1, or found in the backup folder. */
  origin: 'app' | 'v1' | 'found'
  filename: string
  path: string
  local: boolean
  format: 'custom' | 'plain' | 'tar'
  compression: string
  encrypted: boolean
  sizeBytes: number
  sha256: string | null
  serverVersion: string | null
  toolVersion: string | null
  contents: BackupContents | null
  pinned: boolean
  note: string | null
  verification: Verification
  verificationDetail: VerificationDetail | null
  verifiedAt: number | null
  offsiteAt: number | null
  createdAt: number
}

export interface Schedule {
  id: string
  databaseId: string
  databaseName: string
  name: string
  cron: string
  timezone: string
  enabled: boolean
  options: DumpOptions
  retention: RetentionPolicy
  testRestore: boolean
  offsite: boolean
  heartbeatUrl: string | null
  nextRunAt: number | null
  retryAt: number | null
  lastRun: Run | null
}

export type HealthState = 'protected' | 'attention' | 'failing' | 'unprotected'
export interface Health {
  state: HealthState
  /** One plain sentence that says why. */
  reason: string
}

export type DayState = 'good' | 'warning' | 'failed' | 'none'
export interface Day {
  /** Calendar day in the app's time zone, YYYY-MM-DD. */
  date: string
  state: DayState
  good: number
  /** How many of the good ones had a warning. */
  warned: number
  failed: number
}

export interface Database {
  id: string
  name: string
  host: string
  port: number
  dbname: string
  username: string
  hasPassword: boolean
  sslMode: SslMode
  hasRootCert: boolean
  serverVersion: string | null
  sizeBytes: number | null
  health: Health
  days: Day[]
  scheduleCount: number
  nextRunAt: number | null
  lastBackup: Backup | null
  backupCount: number
  backupBytes: number
}

export interface Overview {
  databases: Database[]
  active: Run[]
  recent: Run[]
  backupCount: number
  backupBytes: number
  disk: { free: number; total: number } | null
  /** Things that are set up already; the others are suggested to make the backups safer. */
  setUp: {
    twoFactor: boolean
    notifications: boolean
    offsite: boolean
    encryption: boolean
    testRestore: boolean
  }
  /** Problems found on the server itself, in plain sentences. */
  problems: string[]
  /** What was taken over from version 1, until someone has read it. */
  imported: ImportReport | null
}

export interface ImportReport {
  databases: number
  schedules: number
  backups: number
  /** What could not be taken over exactly, in sentences for people. */
  notes: string[]
}

export interface TableInfo {
  schema: string
  name: string
  bytes: number
  rows: number
}

export interface Inspection {
  serverVersion: string
  serverMajor: number
  sizeBytes: number
  encoding: string
  encrypted: boolean
  canReadAll: boolean
  canCreateDatabase: boolean
  schemas: string[]
  tables: TableInfo[]
  extensions: string[]
  /** Which pg_dump will be used, or null when none of the installed ones is new enough. */
  toolVersion: string | null
  warnings: string[]
}

export interface SessionInfo {
  state: 'setup' | 'signed-out' | 'second-factor' | 'signed-in'
  user?: { username: string; twoFactor: boolean; recoveryCodesLeft: number }
  /** True when the password was entered in the last few minutes. */
  confirmed?: boolean
}

export interface DeviceSession {
  id: string
  current: boolean
  createdAt: number
  seenAt: number
  ip: string
  userAgent: string
}

export interface AuditEntry {
  id: number
  at: number
  actor: string
  action: string
  target: string | null
  ip: string | null
  detail: string | null
}

export interface NotificationSettings {
  email: {
    enabled: boolean
    host: string
    port: number
    security: 'tls' | 'starttls' | 'none'
    username: string
    hasPassword: boolean
    from: string
    to: string[]
  }
  webhook: { enabled: boolean; hasUrl: boolean; hostname: string | null; style: 'slack' | 'discord' | 'json' }
  onSuccess: boolean
}

export interface OffsiteSettings {
  enabled: boolean
  endpoint: string
  region: string
  bucket: string
  prefix: string
  accessKeyId: string
  hasSecret: boolean
  mirrorDeletes: boolean
}

/** What a search for backups in the off-site storage gave. */
export interface FoundOffsite {
  found: number
  /** Backups that could not be added to the list, and why the first of them could not. */
  skipped: number
  example: { key: string; reason: string } | null
}

export interface EncryptionSettings {
  enabled: boolean
  recipient: string | null
  /** False until someone has opened the recovery key, to remind them to store it. */
  keySaved: boolean
}

export interface SystemInfo {
  version: string
  node: string
  timezone: string
  inContainer: boolean
  backupDir: string
  disk: { free: number; total: number } | null
  tools: { major: number; version: string; server: boolean }[]
  testRestore: { available: boolean; reason: string | null; version: string | null }
  trustProxy: number
}

export interface Page<T> {
  items: T[]
  next: string | null
}

export type LiveEvent =
  | { type: 'run'; run: Run }
  | { type: 'log'; runId: string; text: string; from: number }
  | { type: 'changed'; topics: ('databases' | 'schedules' | 'backups' | 'settings')[] }

export interface ApiErrorBody {
  error: { code: string; message: string; hint?: string; fields?: Record<string, string> }
}
