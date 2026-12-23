import { formatBytes, formatContents, formatDuration } from '../../shared/format.ts'
import { DEFAULT_DUMP_OPTIONS, hasOnlyRows } from '../../shared/options.ts'
import type { RestoreInput } from '../../shared/schemas.ts'
import type { RunStep } from '../../shared/types.ts'
import { type BackupRow, isPartial, readContents } from '../data/backups.ts'
import type { DatabaseRow } from '../data/databases.ts'
import { AppError } from '../lib/errors.ts'
import type { ArchiveSource } from '../pg/archive.ts'
import { type PgEnv, pgEnv } from '../pg/connection.ts'
import { contextOf, explain } from '../pg/errors.ts'
import { countRows, probe, runSql } from '../pg/probe.ts'
import { PgProcessError } from '../pg/process.ts'
import {
  addExtensions,
  createDatabase,
  dropDatabase,
  listSchemas,
  raiseCounters,
  readCounters,
  readToc,
  restoreArchive,
  tableIds,
  trimToc,
} from '../pg/restore.ts'
import { errorIn, missingContents, readErrors } from '../pg/restore-errors.ts'
import type { ScanResult } from '../pg/sql-scanner.ts'
import type { PgTools } from '../pg/tools.ts'
import type { Services } from '../services.ts'
import { connect, dumpToFile, register } from './backup.ts'
import { withLocalFile } from './copy.ts'
import type { Job } from './job.ts'
import { checkFile, toolsFor } from './verify.ts'

export const restoreSteps = (input: RestoreInput, row: BackupRow): RunStep[] => [
  ...(row.local === 1 ? [] : [{ key: 'fetch', status: 'pending' } as const]),
  { key: 'check', status: 'pending' },
  ...(input.mode !== 'new' && input.safetyBackup ? [{ key: 'safety', status: 'pending' } as const] : []),
  ...(input.mode === 'new' ? [{ key: 'create', status: 'pending' } as const] : []),
  { key: 'restore', status: 'pending' },
]

/** Refuses combinations that cannot work, before anything is queued. */
export function checkRestore(input: RestoreInput, row: BackupRow, target: DatabaseRow): void {
  const onlyRows = hasOnlyRows(readContents(row))
  if (onlyRows && input.mode !== 'add') throw needsTables()
  if (input.mode === 'new') return
  if (input.confirm !== target.dbname) {
    const message = `Type ${target.dbname} to confirm.`
    throw new AppError(422, 'confirm-name', message, { fields: { confirm: message } })
  }
  if (input.mode === 'add') {
    if (onlyRows) return
    throw new AppError(422, 'has-tables', 'Only a backup without tables can be added to a database.')
  }
  if (row.format === 'plain') {
    throw new AppError(422, 'sql-replace', 'A SQL file can only be restored into a new database.', {
      hint: 'It does not say what has to be removed first.',
    })
  }
}

/** What to do when nobody can tell how far a restore came. */
export const adviceAfterStop = (input: RestoreInput): string =>
  input.mode === 'new'
    ? `Check whether there is a database called “${input.dbname}” now. If this restore made it, it is probably incomplete: remove it, then start again.`
    : 'Check the database, then start the restore again.'

const needsTables = () =>
  new AppError(422, 'only-rows', 'This backup has only rows, so it needs a database with the same tables.', {
    hint: 'Restore it again, and choose the database that the rows have to be added to.',
  })

export async function restore(job: Job, services: Services): Promise<string> {
  const { backups, config, databases, settings } = services
  const input = JSON.parse(job.run.input) as RestoreInput
  const row = backups.require(job.run.backup_id ?? '')
  const database = databases.require(input.databaseId)
  checkRestore(input, row, database)

  const target = databases.target(database)
  job.context = contextOf(target)
  const env = pgEnv(target, config.dataDir)
  const tools = toolsFor(services, row)
  // First of all: a wrong password should not come up after an hour of downloading and reading.
  const server = await probe(services.toolbox, env, job.signal)
  // Only an error that this app can read can be explained or, when it does no harm, skipped.
  const readable = server.speaksEnglish || server.isSuperuser
  if (!server.speaksEnglish && readable) env.PGOPTIONS = '-c lc_messages=C'

  return withLocalFile(job, services, row, async (path) => {
    // Read the whole file first: a restore should not find out halfway that it is damaged.
    const scan = await job.step('check', (say) => checkFile(job, services, row, path, say))
    const source = backups.source(row, settings.identities(), path)
    const serverMajor = server.major
    const work: Work = { job, services, row, database, source, scan, tools, env, serverMajor, readable }
    // A file from elsewhere has been read for the first time now.
    checkRestore(input, backups.require(row.id), database)
    if (input.mode === 'new') return restoreNew(work, input.dbname, input.ownership)
    return input.mode === 'add'
      ? addRows(work, input.safetyBackup)
      : replace(work, input.ownership, input.safetyBackup)
  })
}

interface Work {
  job: Job
  services: Services
  row: BackupRow
  database: DatabaseRow
  source: ArchiveSource
  scan: ScanResult
  tools: PgTools
  env: PgEnv
  serverMajor: number
  /** Whether the errors of the server are in English. */
  readable: boolean
}

async function restoreNew(work: Work, name: string, ownership: boolean): Promise<string> {
  const { job, row, tools, env, serverMajor } = work
  await job.step('create', async (say) => {
    await createDatabase(tools, env, name, row.encoding)
    say(`Created the empty database “${name}”.`)
  })
  const newEnv = { ...env, PGDATABASE: name }
  try {
    await job.step('restore', async (say) => {
      const startedAt = Date.now()
      const notes = await fill(work, newEnv, ownership)
      await analyze(work, newEnv)
      say(
        [
          `Restored ${formatContents(work.scan)} in ${formatDuration(Date.now() - startedAt)}.`,
          ...notes,
        ].join(' '),
      )
    })
  } catch (error) {
    // This run created the database a moment ago, so nothing else can be in it.
    const problem = await dropDatabase(tools, env, name, serverMajor).then(
      () => null,
      (reason: Error) => reason.message,
    )
    if (problem === null) {
      job.log(`Removed the incomplete database “${name}”.`)
      throw error
    }
    job.log(`The incomplete database “${name}” could not be removed: ${problem}`)
    if (job.signal.aborted) throw error
    // Somebody could take it for the complete one, so this has to be more than a line in the log.
    const { code, message, hint } = explain(error, job.context)
    const left = `The incomplete database “${name}” is still on the server, so remove it yourself.`
    throw new AppError(422, code, message, { hint: hint ? `${hint} ${left}` : left })
  }
  return `Restored ${formatContents(work.scan)} into the new database “${name}”.`
}

/**
 * Fills a new database. What the backup says about users that do not exist
 * here, or about things that are not in it, is skipped and reported. The test
 * restore does exactly the same, so a backup that passed it also restores here.
 */
async function fill(work: Work, env: PgEnv, ownership: boolean): Promise<string[]> {
  const { job, row, source, scan, tools, readable } = work
  const partial = isPartial(row)
  await addExtensions(tools, env, scan.extensions, job.signal)
  const toc =
    source.format === 'plain'
      ? undefined
      : trimToc(await readToc(source, tools, job.signal), { extensions: false, schemas: [] })

  const errors: string[] = []
  const stop = new AbortController()
  const signal = AbortSignal.any([job.signal, stop.signal])
  await run(work, env, { ownership, atomic: false, toc, signal }, (error) => {
    errors.push(error)
    if (stop.signal.aborted || readErrors([error], partial).problems.length === 0) return
    // A large restore can take hours, and this one is lost already. If something was refused
    // before, such as an extension, then that is the cause.
    const cause = readErrors(errors, partial).denied[0] ?? error
    stop.abort(
      readable
        ? new PgProcessError('psql', 1, `ERROR:  ${cause}`)
        : new AppError(422, 'unreadable', cause, UNREADABLE),
    )
  })

  const { warnings, notes } = readErrors(errors, partial)
  if (warnings.length > 0) {
    const missing = missingContents(scan, await countRows(tools, env, job.signal))
    if (missing) {
      throw new AppError(422, 'parts-missing', [missing, ...warnings].join(' '), {
        hint: adviceForMissing(work),
      })
    }
  }
  for (const warning of warnings) job.warn(warning)
  return notes
}

function adviceForMissing({ scan, source }: Work): string {
  if (scan.navicat) return 'Version 1 broke this file when it wrote it, so use another backup.'
  return source.format === 'plain'
    ? 'Use a backup of the whole database. Or restore this file by hand, into a database that has what is missing.'
    : 'Use a backup of the whole database. Or first make what is missing in a database, and choose that one under “Replace an existing database”.'
}

const UNREADABLE = {
  hint: 'This server answers in another language, so this app cannot tell a harmless error from a real one. Use a connection with administrator rights: with those, it can ask for English.',
}

/** The rows go into tables that exist already: all of them, or none. */
async function addRows(work: Work, safetyBackup: boolean): Promise<string> {
  const { job, database, tools, env } = work
  if (safetyBackup) await backUpFirst(work)
  const rows = formatContents(work.scan)
  await job.step('restore', async (say) => {
    const startedAt = Date.now()
    const counters = await readCounters(tools, env, job.signal)
    try {
      await run(work, env, { ownership: false, atomic: true })
    } catch (error) {
      const cutOff = job.signal.aborted || explain(error, job.context).code === 'connection-lost'
      job.log(
        cutOff
          ? 'It was cut off. The database has either all of the new rows or none of them.'
          : 'Nothing was changed: the whole restore was undone.',
      )
      throw explainMisfit(error, work)
    } finally {
      await raiseCounters(tools, env, counters).catch((error: Error) =>
        job.warn(
          `Could not check the counters that number new rows. If a new row fails because its number is taken, set the sequence of its table higher. ${error.message}`,
        ),
      )
    }
    try {
      await analyze(work, env)
    } catch {
      // Only stopping gets here. Without this message somebody would add the same rows again.
      job.warn('This was stopped when the new rows were already in place.')
      return
    }
    say(`Added ${rows} in ${formatDuration(Date.now() - startedAt)}.`)
  })
  return `Added ${rows} to “${database.dbname}”.${safetyBackup ? SAVED : ''}`
}

const SAVED = ' The contents from before are in the list of backups.'

async function backUpFirst({ job, services, row, database }: Work): Promise<void> {
  await job.step('safety', async (say) => {
    const quiet = () => {}
    const source = await connect(job, services, database, quiet)
    const dump = await dumpToFile(job, services, source, DEFAULT_DUMP_OPTIONS, quiet)
    const note = `Made before ${row.path.split('/').at(-1)} was restored`
    const made = await register(job, services, source, dump, note, quiet)
    say(`Backed up the current contents first (${formatBytes(made.row.size_bytes)}).`)
  })
}

/** Explains it when the backup and the database that it goes into do not fit together. */
function explainMisfit(error: unknown, { job, row, database }: Work): unknown {
  if (!(error instanceof PgProcessError) || explain(error, job.context).code !== 'unknown') return error
  const onlyRows = hasOnlyRows(readContents(row))
  const errors = error.stderr.split('\n').map(errorIn)
  const missing = errors.find((text) => text?.endsWith(' does not exist'))
  if (missing) {
    const message = `The backup needs something that “${database.dbname}” does not have: ${missing}.`
    const hint = onlyRows
      ? 'Make the same tables first, for example with the migrations of your program.'
      : 'It is not in the backup either. Make it first, or restore into a new database, where this is skipped.'
    return new AppError(422, 'not-there', message, { hint })
  }
  if (onlyRows && errors.some((text) => text?.startsWith('duplicate key value '))) {
    return new AppError(422, 'rows-exist', `Some of these rows are in “${database.dbname}” already.`, {
      hint: 'Adding never overwrites anything. Remove those rows first, or choose a database where these tables are empty.',
    })
  }
  return error
}

/** Everything happens in one transaction: either all of it succeeds, or nothing changes. */
async function replace(work: Work, ownership: boolean, safetyBackup: boolean): Promise<string> {
  const { job, database, tools, env } = work
  if (safetyBackup) await backUpFirst(work)
  await job.step('restore', async (say) => {
    const startedAt = Date.now()
    await addExtensions(tools, env, work.scan.extensions, job.signal)
    const schemas = await listSchemas(tools, env, job.signal)
    const toc = trimToc(await readToc(work.source, tools, job.signal), { extensions: true, schemas })
    const own = { ...env, PGAPPNAME: `Postgres Backup ${job.run.id}` }
    const before = await tableIds(tools, own)
    try {
      await run(work, own, { ownership, atomic: true, replace: true, toc })
      await analyze(work, own)
    } catch (error) {
      // When it is stopped at the very end, the new contents can be in place already.
      const after = await tableIds(tools, own).catch(() => null)
      if (after !== null && after !== before) {
        job.warn('This was stopped when the new contents were already in place.')
        return
      }
      job.log(
        after === null
          ? 'The database did not answer afterwards. It has either all of the new contents or all of the old ones.'
          : 'Nothing was changed: the whole restore was undone.',
      )
      throw explainMisfit(error, work)
    }
    say(`Restored ${formatContents(work.scan)} in ${formatDuration(Date.now() - startedAt)}.`)
  })
  return `Replaced the contents of “${database.dbname}”: ${formatContents(work.scan)}.${safetyBackup ? SAVED : ''}`
}

async function run(
  work: Work,
  env: PgEnv,
  how: { ownership: boolean; atomic: boolean; replace?: boolean; toc?: string; signal?: AbortSignal },
  onError?: (error: string) => void,
): Promise<void> {
  const { job, source, tools, serverMajor } = work
  await restoreArchive({
    source,
    tools,
    env,
    serverMajor,
    signal: job.signal,
    ...how,
    // Indexes are built after the last byte has been read, so the bar waits a little before the end.
    onProgress: (fraction) => job.progress(fraction * 0.9),
    onLine: (line) => {
      job.log(line)
      const error = errorIn(line)
      if (error !== null) onError?.(error)
    },
  })
}

/** Without fresh statistics, the first queries after a restore can be very slow. */
async function analyze({ job, tools }: Work, env: PgEnv): Promise<void> {
  try {
    await runSql(tools, env, 'ANALYZE;', { signal: job.signal, timeoutMs: 30 * 60_000 })
  } catch (error) {
    job.signal.throwIfAborted()
    job.log(`Could not update the statistics: ${(error as Error).message}`)
  }
}
