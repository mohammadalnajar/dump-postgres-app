import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { passwordProblem } from '../shared/password.ts'
import { LOG_LEVELS, type LogLevel } from './lib/log.ts'

export interface Config {
  port: number
  /** The port to mention to people. In Docker the port outside the container can be another one. */
  shownPort: number
  host: string
  /** '' at the root, or '/sub/path' without a trailing slash. */
  basePath: string
  title: string
  dataDir: string
  backupDir: string
  sandboxDir: string
  webDir: string
  /** How many reverse proxies in front of the app may be believed. 0 = none. */
  trustProxy: number
  timezone: string
  logLevel: LogLevel
  encryptionKey?: string
  /** An account to create on the first start, when the environment holds a strong password. */
  firstUser?: { username: string; password: string }
  /** Why AUTH_USERNAME/AUTH_PASSWORD were not used, to explain it in the log. */
  firstUserProblem?: string
  /** CRON_ENCRYPTION_KEY from version 1, only used to import its saved passwords. */
  legacyKey?: string
  /** AUTO_CLEAN_DAYS from version 1, which deleted every older file. Becomes a rule of the imported schedules. */
  legacyCleanDays: number
  maxConcurrentRuns: number
  runTimeoutMs: number
  sessionIdleMs: number
  sessionMaxMs: number
  pgBinDirs: string[]
}

type Env = Record<string, string | undefined>

const HOUR = 3_600_000

export function loadConfig(env: Env = process.env, root = resolve(import.meta.dirname, '..')): Config {
  const text = (name: string) => env[name]?.trim() || undefined
  const number = (name: string, fallback: number, min: number, max: number) => {
    const raw = text(name)
    if (raw === undefined) return fallback
    const value = Number(raw)
    if (!Number.isFinite(value) || value < min || value > max) {
      throw new Error(`${name} must be a number from ${min} to ${max}, but it is "${raw}".`)
    }
    return value
  }

  const dataDir = resolve(root, text('DATA_DIR') ?? 'data')
  const username = text('AUTH_USERNAME')
  const password = env.AUTH_PASSWORD || undefined
  const problem = firstUserProblem(username, password)

  const appPort = number('APP_PORT', 0, 0, 65535)
  const port = number('PORT', appPort || 8080, 0, 65535)

  return {
    port,
    shownPort: appPort || port,
    host: text('HOST') ?? '127.0.0.1',
    basePath: normalizeBasePath(text('APP_BASE_PATH')),
    title: text('APP_TITLE') ?? 'Postgres Backup',
    dataDir,
    backupDir: resolve(root, text('BACKUP_DIR') ?? 'backups'),
    sandboxDir: resolve(root, text('SANDBOX_DIR') ?? defaultSandboxDir(dataDir)),
    webDir: resolve(root, text('WEB_DIR') ?? 'dist/web'),
    trustProxy: parseTrustProxy(text('TRUST_PROXY')),
    timezone: validTimezone(text('TZ')) ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? 'UTC',
    logLevel: parseLogLevel(text('LOG_LEVEL')),
    encryptionKey: secretFrom(env, 'APP_ENCRYPTION_KEY'),
    firstUser: username && password && !problem ? { username, password } : undefined,
    firstUserProblem: problem,
    legacyKey: text('CRON_ENCRYPTION_KEY'),
    legacyCleanDays: Math.max(0, Number.parseInt(text('AUTO_CLEAN_DAYS') ?? '', 10) || 0),
    maxConcurrentRuns: number('MAX_CONCURRENT_RUNS', 2, 1, 16),
    runTimeoutMs: number('RUN_TIMEOUT_HOURS', 12, 0.01, 240) * HOUR,
    sessionIdleMs: number('SESSION_IDLE_HOURS', 12, 0.1, 720) * HOUR,
    sessionMaxMs: 7 * 24 * HOUR,
    pgBinDirs: (text('PG_BIN_DIRS') ?? '').split(':').filter(Boolean),
  }
}

/**
 * Root starts test servers as another user, who cannot enter the data folder.
 * Every installation gets a folder of its own, because a starting app removes
 * what it finds there.
 */
function defaultSandboxDir(dataDir: string): string {
  if (process.getuid?.() !== 0) return `${dataDir}/sandbox`
  return `/var/tmp/postgres-backup-${createHash('sha256').update(dataDir).digest('hex').slice(0, 12)}`
}

/** Reads NAME, or the file that NAME_FILE points to (the Docker secrets convention). */
function secretFrom(env: Env, name: string): string | undefined {
  const path = env[`${name}_FILE`]?.trim()
  if (path) {
    if (!existsSync(path)) throw new Error(`${name}_FILE points to ${path}, but that file does not exist.`)
    return readFileSync(path, 'utf8').trim()
  }
  return env[name]?.trim() || undefined
}

function firstUserProblem(username?: string, password?: string): string | undefined {
  if (!username && !password) return undefined
  if (!username || !password) return 'AUTH_USERNAME and AUTH_PASSWORD must both be set'
  if (/^\$2[aby]\$/.test(password)) return 'AUTH_PASSWORD is a bcrypt hash, which cannot be converted'
  const problem = passwordProblem(password, username)
  return problem ? `AUTH_PASSWORD is too weak (${problem})` : undefined
}

function normalizeBasePath(value: string | undefined): string {
  const path = `/${(value ?? '').split('/').filter(Boolean).join('/')}`
  if (path === '/') return ''
  if (!/^(\/[\w.~-]+)+$/.test(path)) throw new Error(`APP_BASE_PATH "${value}" is not a valid path.`)
  return path
}

function parseTrustProxy(value: string | undefined): number {
  if (!value || /^(false|no|off)$/i.test(value)) return 0
  if (/^(true|yes|on)$/i.test(value)) return 1
  const hops = Number(value)
  if (Number.isInteger(hops) && hops >= 0 && hops <= 10) return hops
  throw new Error('TRUST_PROXY must be true, false, or the number of reverse proxies in front of the app.')
}

function parseLogLevel(value = 'info'): LogLevel {
  const level = LOG_LEVELS.find((candidate) => candidate === value.toLowerCase())
  if (!level) throw new Error(`LOG_LEVEL must be one of ${LOG_LEVELS.join(', ')}.`)
  return level
}

export function validTimezone(value: string | undefined): string | undefined {
  if (!value) return undefined
  try {
    return new Intl.DateTimeFormat('en', { timeZone: value }).resolvedOptions().timeZone && value
  } catch {
    return undefined
  }
}
