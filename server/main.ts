import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { serve } from '@hono/node-server'
import { plural } from '../shared/format.ts'
import { type Config, loadConfig } from './config.ts'
import { findNewFiles, noticeMissingFiles, removeUnfinishedFiles } from './data/find-files.ts'
import { createApp } from './http/app.ts'
import { Runner } from './jobs/runner.ts'
import { Scheduler } from './jobs/scheduler.ts'
import { importVersion1 } from './legacy/import.ts'
import { errorMessage } from './lib/errors.ts'
import { newCode } from './lib/ids.ts'
import { lockFolder } from './lib/lock.ts'
import { log, setLogLevel } from './lib/log.ts'
import { appVersion } from './lib/system.ts'
import { noticeMissingCopies } from './offsite/find.ts'
import { cleanSandboxes, sandboxProblem } from './pg/sandbox.ts'
import type { Toolbox } from './pg/tools.ts'
import { createServices, type Services } from './services.ts'

const DAY = 86_400_000

export interface RunningApp {
  services: Services
  runner: Runner
  scheduler: Scheduler
  port: number
  setupCode: { value: string | null }
  stop: () => Promise<void>
}

export async function startApp(config: Config, toolbox?: Toolbox): Promise<RunningApp> {
  setLogLevel(config.logLevel)
  const services = await createServices(config, toolbox)
  const lock = lockFolder(join(config.dataDir, 'app.lock'))
  if (!lock) {
    services.db.close()
    throw new Error(
      `Another copy of this app is already running with the folder ${config.dataDir}. Stop that one first, or set DATA_DIR and BACKUP_DIR to other folders.`,
    )
  }
  try {
    return await run(services, lock.release)
  } catch (error) {
    services.db.close()
    lock.release()
    throw error
  }
}

async function run(services: Services, unlock: () => void): Promise<RunningApp> {
  const { backups, config, databases } = services

  cleanSandboxes(config.sandboxDir)
  removeUnfinishedFiles(config.backupDir)
  importVersion1(services)
  noticeMissingFiles(backups)
  findNewFiles(backups, databases.list())
  reportTools(services)

  const setupCode = { value: await firstAccount(services) }
  const runner = new Runner(services)
  const scheduler = new Scheduler(services, runner)
  const app = createApp({ services, runner, setupCode })

  const server = await new Promise<ReturnType<typeof serve>>((resolve, reject) => {
    const starting = serve({ fetch: app.fetch, port: config.port, hostname: config.host }, () =>
      resolve(starting),
    )
    starting.once('error', (error: NodeJS.ErrnoException) =>
      reject(
        error.code === 'EADDRINUSE'
          ? new Error(`Port ${config.port} is already in use. Set PORT to another one.`)
          : error,
      ),
    )
  })
  const { port } = server.address() as AddressInfo
  const address = addressOf(config, port)
  log.info(`Postgres Backup ${appVersion} is ready`, { address, timezone: config.timezone })
  if (setupCode.value) {
    log.info(
      `Open ${address}/setup?code=${setupCode.value} to create your account. The setup code is ${setupCode.value}`,
    )
  }

  runner.start()
  scheduler.start()
  const stopping = new AbortController()
  const daily = setInterval(() => void housekeeping(services, stopping.signal), DAY)
  void housekeeping(services, stopping.signal)

  return {
    services,
    runner,
    scheduler,
    port,
    setupCode,
    stop: async () => {
      clearInterval(daily)
      stopping.abort()
      scheduler.stop()
      const closed = new Promise<void>((resolve) => server.close(() => resolve()))
      if ('closeAllConnections' in server) server.closeAllConnections()
      await runner.stop()
      await closed
      services.db.close()
      unlock()
    },
  }
}

/** Where people find the app. Behind a reverse proxy, only the proxy knows the real name. */
function addressOf(config: Config, port: number): string {
  if (config.trustProxy > 0) return `https://your-address${config.basePath}`
  const host = ['0.0.0.0', '::'].includes(config.host) ? 'localhost' : config.host
  return `http://${host}:${config.shownPort || port}${config.basePath}`
}

/** Creates the account from the environment, or returns the code that is needed to create it in the browser. */
async function firstAccount({ accounts, config }: Services): Promise<string | null> {
  if (accounts.any()) return null
  if (config.firstUser) {
    await accounts.createFirst(config.firstUser.username, config.firstUser.password)
    log.info('created the account from AUTH_USERNAME and AUTH_PASSWORD', {
      advice: 'you can remove AUTH_PASSWORD from the environment now',
    })
    return null
  }
  if (config.firstUserProblem) log.warn(`${config.firstUserProblem}, so no account was created from it`)
  return newCode(3)
}

function reportTools({ toolbox }: Services): void {
  if (toolbox.all.length === 0) {
    log.error('no PostgreSQL client tools were found', { needed: 'pg_dump, pg_restore and psql' })
    return
  }
  log.info('PostgreSQL client tools', { versions: toolbox.all.map((tools) => tools.version).join(', ') })
  const problem = sandboxProblem(toolbox)
  if (problem) log.warn('test restores are not available', { reason: problem })
}

async function housekeeping(services: Services, signal: AbortSignal): Promise<void> {
  const { audit, backups, runs, sessions } = services
  try {
    sessions.removeExpired()
    audit.trim()
    runs.trim()
    const { missing } = noticeMissingFiles(backups)
    if (missing > 0) log.warn(`${plural(missing, 'backup file')} disappeared`)
  } catch (error) {
    log.error('housekeeping failed', { reason: errorMessage(error) })
  }
  try {
    await noticeMissingCopies(services, signal)
  } catch (error) {
    if (!signal.aborted) log.warn('could not check the off-site copies', { reason: errorMessage(error) })
  }
}

if (import.meta.main) {
  // Everything the app writes is for the app alone, also what SQLite creates.
  process.umask(0o077)
  try {
    const app = await startApp(loadConfig())
    let stopping = false
    for (const signal of ['SIGTERM', 'SIGINT'] as const) {
      process.on(signal, () => {
        if (stopping) return
        stopping = true
        log.info('stopping', { signal })
        void app.stop().then(() => process.exit(0))
        setTimeout(() => process.exit(1), 9000).unref()
      })
    }
  } catch (error) {
    log.error(`The app could not start. ${errorMessage(error)}`)
    process.exit(1)
  }
}
