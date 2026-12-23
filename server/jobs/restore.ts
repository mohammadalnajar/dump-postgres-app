import { formatBytes, formatDuration, plural } from '../../shared/format.ts'
import { DEFAULT_DUMP_OPTIONS } from '../../shared/options.ts'
import type { RestoreInput } from '../../shared/schemas.ts'
import type { RunStep } from '../../shared/types.ts'
import type { BackupRow } from '../data/backups.ts'
import type { DatabaseRow } from '../data/databases.ts'
import { AppError } from '../lib/errors.ts'
import type { ArchiveSource } from '../pg/archive.ts'
import { type PgEnv, pgEnv } from '../pg/connection.ts'
import { probe, runSql } from '../pg/probe.ts'
import {
  addExtensions,
  createDatabase,
  dropDatabase,
  listSchemas,
  readToc,
  restoreArchive,
  tableIds,
  trimToc,
} from '../pg/restore.ts'
import { readErrors } from '../pg/restore-errors.ts'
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
  ...(input.mode === 'replace' && input.safetyBackup ? [{ key: 'safety', status: 'pending' } as const] : []),
  ...(input.mode === 'new' ? [{ key: 'create', status: 'pending' } as const] : []),
  { key: 'restore', status: 'pending' },
]

/** Refuses combinations that cannot work, before anything is queued. */
export function checkRestore(input: RestoreInput, row: BackupRow, target: DatabaseRow): void {
  if (input.mode === 'new') return
  if (input.confirm !== target.dbname) {
    const message = `Type ${target.dbname} to confirm.`
    throw new AppError(422, 'confirm-name', message, { fields: { confirm: message } })
  }
  if (row.format === 'plain') {
    throw new AppError(422, 'sql-replace', 'A SQL file can only be restored into a new database.', {
      hint: 'It does not say what has to be removed first.',
    })
  }
  if (JSON.parse(row.contents ?? '{}').options?.contents === 'data') {
    throw new AppError(422, 'data-replace', 'This backup has data only, so it cannot replace a database.')
  }
}

export async function restore(job: Job, services: Services): Promise<string> {
  const { backups, config, databases, settings } = services
  const input = JSON.parse(job.run.input) as RestoreInput
  const row = backups.require(job.run.backup_id ?? '')
  const database = databases.require(input.databaseId)
  checkRestore(input, row, database)

  const target = databases.target(database)
  job.context = { ...job.context, host: target.host, port: target.port, username: target.username }
  const env = pgEnv(target, config.dataDir)
  const tools = toolsFor(services, row)
  // First of all: a wrong password should not come up after an hour of downloading and reading.
  const { major: serverMajor } = await probe(services.toolbox, env, job.signal)

  return withLocalFile(job, services, row, async (path) => {
    // Read the whole file first: a restore should not find out halfway that it is damaged.
    const scan = await job.step('check', (say) => checkFile(job, services, row, path, say))
    const source = backups.source(row, settings.identities(), path)
    const work: Work = { job, services, row, database, source, scan, tools, env, serverMajor }
    return input.mode === 'new'
      ? restoreNew(work, input.dbname, input.ownership)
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
}

async function restoreNew(work: Work, name: string, ownership: boolean): Promise<string> {
  const { job, row, tools, env } = work
  await job.step('create', async (say) => {
    await createDatabase(tools, env, name, row.encoding, job.signal)
    say(`Created the empty database “${name}”.`)
  })
  const newEnv = { ...env, PGDATABASE: name }
  try {
    await job.step('restore', async (say) => {
      const startedAt = Date.now()
      let notes: string[] = []
      if (work.source.format === 'plain') notes = await restoreSqlFile(work, newEnv)
      else {
        const toc = trimToc(await readToc(work.source, tools, job.signal), { extensions: false, schemas: [] })
        await run(work, newEnv, { ownership, atomic: true, toc })
      }
      await analyze(work, newEnv)
      say(
        [`Restored ${contents(work.scan)} in ${formatDuration(Date.now() - startedAt)}.`, ...notes].join(' '),
      )
    })
  } catch (error) {
    // This run created the database a moment ago, so nothing else can be in it.
    await dropDatabase(tools, env, name).then(
      () => job.log(`Removed the incomplete database “${name}”.`),
      (problem: Error) =>
        job.log(`The incomplete database “${name}” could not be removed: ${problem.message}`),
    )
    throw error
  }
  return `Restored ${contents(work.scan)} into the new database “${name}”.`
}

/** Everything happens in one transaction: either all of it succeeds, or nothing changes. */
async function replace(work: Work, ownership: boolean, safetyBackup: boolean): Promise<string> {
  const { job, services, row, database, tools, env } = work
  let safety: BackupRow | undefined
  if (safetyBackup) {
    safety = await job.step('safety', async (say) => {
      const quiet = () => {}
      const source = await connect(job, services, database, quiet)
      const dump = await dumpToFile(job, services, source, DEFAULT_DUMP_OPTIONS, quiet)
      const made = await register(
        job,
        services,
        source,
        dump,
        `Made before ${row.path.split('/').at(-1)} was restored`,
        quiet,
      )
      say(`Backed up the current contents first (${formatBytes(made.row.size_bytes)}).`)
      return made.row
    })
  }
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
      throw error
    }
    say(`Replaced ${contents(work.scan)} in ${formatDuration(Date.now() - startedAt)}.`)
  })
  const saved = safety ? ' The contents from before are in the list of backups.' : ''
  return `Replaced “${database.dbname}” with ${contents(work.scan)}.${saved}`
}

/**
 * A SQL file is a list of statements, also about users that may not exist here.
 * It is therefore run to the end, and all errors are judged together: what is
 * about a missing user is skipped and reported, everything else is a failure.
 */
async function restoreSqlFile(work: Work, env: PgEnv): Promise<string[]> {
  const errors: string[] = []
  await run(work, env, { ownership: true, atomic: false }, errors)
  const { problems, denied, notes } = readErrors(errors, false)
  const all = [...problems, ...denied]
  if (all.length === 0) return notes
  throw new AppError(
    422,
    'restore-failed',
    `PostgreSQL reported ${plural(all.length, 'error')}. The first one: ${all[0]}`,
    {
      hint: 'The new database was removed again. The log below shows every error.',
    },
  )
}

async function run(
  work: Work,
  env: PgEnv,
  how: { ownership: boolean; atomic: boolean; replace?: boolean; toc?: string },
  errors?: string[],
): Promise<void> {
  const { job, source, tools, serverMajor } = work
  await restoreArchive({
    source,
    tools,
    env,
    serverMajor,
    ...how,
    signal: job.signal,
    // Indexes are built after the last byte has been read, so the bar waits a little before the end.
    onProgress: (fraction) => job.progress(fraction * 0.9),
    onLine: (line) => {
      if (/error:/i.test(line)) errors?.push(line)
      job.log(line)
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

const contents = (scan: ScanResult) =>
  `${plural(scan.tables, 'table')}${scan.rows === null ? '' : ` with ${plural(scan.rows, 'row')}`}`
