import { accessSync, constants, existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { Accounts } from './auth/accounts.ts'
import { Audit } from './auth/audit.ts'
import { Sessions } from './auth/sessions.ts'
import { Throttle } from './auth/throttle.ts'
import type { Config } from './config.ts'
import { Backups } from './data/backups.ts'
import { Databases } from './data/databases.ts'
import { Runs } from './data/runs.ts'
import { Schedules } from './data/schedules.ts'
import { Db } from './db/index.ts'
import { Bus } from './lib/bus.ts'
import { loadMasterKey, SecretBox, WITHOUT_KEY } from './lib/crypto.ts'
import { log } from './lib/log.ts'
import { inContainer } from './lib/system.ts'
import { Notifier } from './notify/notifier.ts'
import { S3 } from './offsite/s3.ts'
import { Toolbox } from './pg/tools.ts'
import { Settings } from './settings.ts'

/** Everything the routes and the jobs share. */
export interface Services {
  config: Config
  db: Db
  box: SecretBox
  bus: Bus
  accounts: Accounts
  sessions: Sessions
  throttle: Throttle
  audit: Audit
  settings: Settings
  databases: Databases
  schedules: Schedules
  runs: Runs
  backups: Backups
  toolbox: Toolbox
  notifier: Notifier
  /** The off-site storage, or null when it is switched off. */
  offsite: () => S3 | null
}

export async function createServices(config: Config, toolbox?: Toolbox): Promise<Services> {
  makeWritable(config.dataDir)
  makeWritable(config.backupDir)

  const dbPath = join(config.dataDir, 'app.db')
  const isNew = !existsSync(dbPath)
  const master = loadMasterKey(config.dataDir, config.encryptionKey, isNew)
  const db = new Db(dbPath)
  const box = new SecretBox(master.key)
  const settings = new Settings(db, box)
  checkKey(settings, box, master.source)
  if (isNew && master.source === 'file') {
    log.info('created an encryption key for saved passwords', {
      file: join(config.dataDir, 'secret.key'),
      advice: 'keep a copy of it somewhere else',
    })
  }

  return {
    config,
    db,
    box,
    bus: new Bus(),
    accounts: new Accounts(db, box),
    sessions: new Sessions(db, config),
    throttle: new Throttle(db),
    audit: new Audit(db),
    settings,
    databases: new Databases(db, box),
    schedules: new Schedules(db),
    runs: new Runs(db),
    backups: new Backups(db, config.backupDir),
    toolbox: toolbox ?? (await Toolbox.discover(config.pgBinDirs)),
    notifier: new Notifier(settings, config.title),
    offsite: () => {
      const stored = settings.get('offsite')
      return stored.enabled && stored.secretAccessKey
        ? new S3({ ...stored, secretAccessKey: stored.secretAccessKey })
        : null
    },
  }
}

function makeWritable(dir: string): void {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o750 })
  } catch (error) {
    throw new Error(`The folder ${dir} cannot be created: ${(error as Error).message}`)
  }
  try {
    accessSync(dir, constants.R_OK | constants.W_OK | constants.X_OK)
  } catch {
    const user = `${process.getuid?.()}:${process.getgid?.()}`
    const advice = inContainer
      ? `On your machine, run scripts/folders.sh and start the app again. That is for new folders. When yours have files in them already: sudo chown -R ${user} data backups`
      : `Make its user the owner: sudo chown -R ${user} ${dir}`
    throw new Error(`The app may not write in ${dir}. ${advice}`)
  }
}

/**
 * Version 1 lost all of its jobs when it was started with a different key. Here
 * a wrong key stops the app before it can touch anything.
 */
function checkKey(settings: Settings, box: SecretBox, source: string): void {
  const known = settings.getText('key-fingerprint')
  if (known === undefined) {
    settings.setText('key-fingerprint', box.fingerprint())
    return
  }
  if (known !== box.fingerprint()) {
    throw new Error(
      source === 'environment'
        ? `APP_ENCRYPTION_KEY is not the key that this data folder was encrypted with. Set the original key again. ${WITHOUT_KEY}`
        : `data/secret.key is not the key that this data folder was encrypted with. Put the original file back. ${WITHOUT_KEY}`,
    )
  }
}
