import { createDecipheriv } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { cronProblem } from '../../shared/cron.ts'
import { joinWords, plural } from '../../shared/format.ts'
import { DEFAULT_DUMP_OPTIONS } from '../../shared/options.ts'
import { KEEP_EVERYTHING } from '../../shared/retention.ts'
import { type DumpOptions, dumpOptions, type RetentionPolicy } from '../../shared/schemas.ts'
import type { ImportReport } from '../../shared/types.ts'
import type { DatabaseRow } from '../data/databases.ts'
import { findNewFiles, type legacyStamp, type Owner } from '../data/find-files.ts'
import type { ScheduleRow } from '../data/schedules.ts'
import { log } from '../lib/log.ts'
import type { Services } from '../services.ts'

/** data/cron-jobs.json as version 1 wrote it. Unknown and missing fields are fine. */
const text = z
  .string()
  .nullish()
  .transform((value) => value?.trim() || '')
const job = z.object({
  name: z.string().min(1),
  cronPattern: z.string(),
  enabled: z.boolean().default(true),
  config: z.object({
    host: z.string().min(1),
    port: z.coerce.number().int().min(1).max(65535).catch(5432),
    db: z.string().min(1),
    user: z.string().min(1),
    password: z.string().nullish(),
    encryptedPassword: z.object({ iv: z.string(), authTag: z.string(), encrypted: z.string() }).nullish(),
    format: text,
    outputStyle: text,
    onlySchema: text,
    onlyData: z.boolean().nullish(),
    excludeSchema: text,
    includeOwner: z.boolean().nullish(),
    extraArgs: text,
    cleanup: z
      .object({
        enabled: z.boolean().nullish(),
        method: z.string().nullish(),
        retentionDays: z.coerce.number().int().min(0).nullish().catch(null),
        retentionCount: z.coerce.number().int().min(0).nullish().catch(null),
      })
      .nullish(),
  }),
})
export type LegacyJob = z.infer<typeof job>

/**
 * Takes over the jobs and files of version 1, once, on the first start of
 * version 2. The old files are read and never changed, so going back stays
 * possible.
 */
export function importVersion1(services: Services): ImportReport | null {
  const { config, settings, databases } = services
  const file = join(config.dataDir, 'cron-jobs.json')
  if (settings.getText('v1-import') !== undefined || databases.list().length > 0 || !existsSync(file))
    return null

  const notes: string[] = []
  const jobs = readJobs(file, notes)
  const report = services.db.tx(() => {
    const made = jobs.map((entry) => importJob(services, entry, notes)).filter((entry) => entry !== null)
    if (config.legacyCleanDays > 0) {
      notes.push(
        `AUTO_CLEAN_DAYS is not used any more. Schedules without a rule of their own now keep the last ${plural(config.legacyCleanDays, 'day')}. Backups that you make by hand stay until you delete them.`,
      )
    }
    const owner = ownerFinder(made)
    const files = findNewFiles(services.backups, databases.list(), owner)
    const result: ImportReport = {
      databases: databases.list().length,
      schedules: made.length,
      backups: files.length,
      notes,
    }
    settings.setText('v1-import', JSON.stringify(result))
    return result
  })
  log.info('took over the data of version 1', { ...report, notes: undefined })
  for (const note of notes) log.warn(note)
  services.audit.add({
    actor: 'system',
    action: 'v1.import',
    detail: `${plural(report.schedules, 'schedule')}, ${plural(report.backups, 'backup')}`,
  })
  return report
}

/** The report of the import, until someone has read it. */
export function unreadImport({ settings }: Services): ImportReport | null {
  const text = settings.getText('v1-import')
  const report = text ? (JSON.parse(text) as ImportReport & { read?: boolean }) : null
  return report && !report.read ? report : null
}

export function markImportRead(services: Services): void {
  const report = unreadImport(services)
  if (report) services.settings.setText('v1-import', JSON.stringify({ ...report, read: true }))
}

function readJobs(file: string, notes: string[]): LegacyJob[] {
  let entries: unknown
  try {
    entries = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    notes.push('data/cron-jobs.json from version 1 is damaged, so no schedules could be taken over.')
    return []
  }
  if (!Array.isArray(entries)) return []
  return entries.flatMap((entry) => {
    const parsed = job.safeParse(entry)
    if (parsed.success) return [parsed.data]
    notes.push(
      `The job “${String((entry as { name?: unknown })?.name ?? 'without a name')}” is incomplete and was not taken over.`,
    )
    return []
  })
}

interface Imported {
  entry: LegacyJob
  database: DatabaseRow
  schedule: ScheduleRow
}

function importJob(services: Services, entry: LegacyJob, notes: string[]): Imported | null {
  const { config, databases, schedules, toolbox } = services
  const cron = fiveFields(entry.cronPattern)
  const problem = cronProblem(cron, config.timezone)
  if (problem) {
    notes.push(
      `The job “${entry.name}” has a schedule that is not valid (${entry.cronPattern}) and was not taken over.`,
    )
    return null
  }
  const database = databaseFor(services, entry, notes)
  const schedule = schedules.create({
    databaseId: databases.require(database.id).id,
    name: entry.name.slice(0, 80),
    cron,
    timezone: config.timezone,
    enabled: entry.enabled,
    options: optionsFor(entry, notes),
    retention: retentionFor(entry, config.legacyCleanDays),
    testRestore: toolbox.sandbox !== undefined,
    offsite: false,
    heartbeatUrl: null,
  })
  return { entry, database, schedule }
}

/** Version 1 kept the connection inside every job. Here, jobs for the same database share one. */
function databaseFor(services: Services, entry: LegacyJob, notes: string[]): DatabaseRow {
  const { config, databases } = services
  const { host, port, db: dbname, user: username } = entry.config
  const same = databases
    .list()
    .find(
      (row) => row.host === host && row.port === port && row.dbname === dbname && row.username === username,
    )
  if (same) return same

  const taken = new Set(databases.list().map((row) => row.name.toLowerCase()))
  const names = [
    dbname,
    `${dbname} on ${host}`,
    `${dbname} on ${host}:${port}`,
    `${dbname} as ${username} on ${host}:${port}`,
  ]
  const name = names
    .map((candidate) => candidate.slice(0, 80))
    .find((candidate) => !taken.has(candidate.toLowerCase()))
  const password = readPassword(entry, config.legacyKey)
  if (password === undefined) {
    notes.push(
      `The password for “${dbname}” could not be read, because CRON_ENCRYPTION_KEY is missing or is not the key of version 1. Open the database, choose “Change” and enter it again.`,
    )
  }
  return databases.create({
    name: name ?? `${dbname} ${taken.size + 1}`,
    host,
    port,
    dbname,
    username,
    password: password || undefined,
    sslMode: 'prefer',
  })
}

/** Returns null when there was no password, and undefined when it cannot be decrypted. */
export function readPassword(entry: LegacyJob, key: string | undefined): string | null | undefined {
  const { encryptedPassword, password } = entry.config
  if (!encryptedPassword) return password || null
  if (!key || !/^[0-9a-f]{64}$/i.test(key)) return undefined
  try {
    const decipher = createDecipheriv(
      'aes-256-gcm',
      Buffer.from(key, 'hex'),
      Buffer.from(encryptedPassword.iv, 'hex'),
      {
        authTagLength: 16,
      },
    )
    decipher.setAuthTag(Buffer.from(encryptedPassword.authTag, 'hex'))
    return decipher.update(encryptedPassword.encrypted, 'hex', 'utf8') + decipher.final('utf8')
  } catch {
    return undefined
  }
}

/**
 * node-cron also accepted a first field for seconds. And with both a day of the
 * month and a weekday it only ran when both matched. Cron runs when either of
 * them does, unless there is a plus sign in front of the weekday.
 */
export function fiveFields(pattern: string): string {
  const fields = pattern.trim().split(/\s+/)
  if (fields.length === 6) fields.shift()
  if (fields.length === 5 && fields[2] !== '*' && fields[4] !== '*') fields[4] = `+${fields[4]}`
  return fields.join(' ')
}

export function optionsFor(entry: LegacyJob, notes: string[]): DumpOptions {
  const { config } = entry
  const onlySchema = withoutCapitals(config.onlySchema)
  const excludeSchema = withoutCapitals(config.excludeSchema)
  const portable = config.outputStyle === 'navicat'
  const plain = portable || config.format === 'plain' || config.format === ''
  const options: DumpOptions = {
    ...DEFAULT_DUMP_OPTIONS,
    format: plain ? 'plain' : 'custom',
    compression: plain ? 'none' : 'gzip',
    contents: config.onlyData ? 'data' : 'all',
    ownership: config.includeOwner !== false && !portable,
    portable,
  }
  const changes: string[] = []
  // Names go in exactly now, so a pattern cannot be taken over. Backing up more is the safe choice.
  if (onlySchema) {
    if (isExact(onlySchema)) options.includeSchemas = [onlySchema]
    else changes.push(`it now backs up all schemas instead of “${config.onlySchema}”`)
  }
  if (excludeSchema) {
    if (isExact(excludeSchema)) options.excludeSchemas = [excludeSchema]
    else changes.push(`it no longer leaves out “${config.excludeSchema}”`)
  }
  if (config.format === 'tar' || config.format === 'directory')
    changes.push('it now writes one compressed .dump file')
  if (portable) changes.push('the Navicat style, which could change data, was replaced by portable SQL')
  if (config.extraArgs) changes.push(`the extra arguments “${config.extraArgs}” are not used any more`)
  if (changes.length > 0)
    notes.push(`The job “${entry.name}” works a little differently: ${joinWords(changes)}.`)
  return dumpOptions.parse(options)
}

/** Version 1 gave these names to pg_dump as patterns, in which it reads A to Z as a to z. */
const withoutCapitals = (name: string | undefined) =>
  name?.replace(/[A-Z]+/g, (letters) => letters.toLowerCase())

const isExact = (name: string) => !/[*?|[\](){}+.^$"]/.test(name)

/** AUTO_CLEAN_DAYS counted for every file. It still does for jobs without a rule of their own. */
export function retentionFor(entry: LegacyJob, autoCleanDays = 0): RetentionPolicy {
  const { cleanup } = entry.config
  // A rule that was set to zero would keep nothing; here that means "no rule".
  const days = cleanup?.enabled && cleanup.method !== 'count' ? (cleanup.retentionDays ?? 0) : 0
  const count = cleanup?.enabled && cleanup.method !== 'days' ? (cleanup.retentionCount ?? 0) : 0
  const keepDays = days + count > 0 ? days : autoCleanDays
  return { ...KEEP_EVERYTHING, keepDays: Math.min(keepDays, 36_500), keepLast: Math.min(count, 10_000) }
}

/** The way version 1 turned names into file names. */
const fileName = (name: string) => name.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80) || 'db'

/** Says which job made a file. The whole name has to match, so "app" never takes the files of "app_staging". */
function ownerFinder(made: Imported[]) {
  return (_: string, stamp: ReturnType<typeof legacyStamp>): Owner | null => {
    if (!stamp) return null
    const byJob = made.find(
      ({ entry }) => stamp.prefix === `${fileName(entry.config.db)}_${fileName(entry.name)}`,
    )
    const byDatabase = made.find(({ entry }) => stamp.prefix === fileName(entry.config.db))
    const owner = byJob ?? byDatabase
    if (!owner) return { origin: 'v1' }
    return {
      origin: 'v1',
      database_id: owner.database.id,
      database_name: owner.database.name,
      schedule_id: byJob ? byJob.schedule.id : null,
      schedule_name: byJob ? byJob.schedule.name : null,
    }
  }
}
