import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { SslMode } from '../../shared/schemas.ts'
import { sha256 } from '../lib/crypto.ts'
import { AppError } from '../lib/errors.ts'

export interface PgTarget {
  host: string
  port: number
  dbname: string
  username: string
  password: string | null
  sslMode: SslMode
  sslRootCert: string | null
}

export type PgEnv = Record<string, string>

const SYSTEM_CERTIFICATES = [
  '/etc/ssl/certs/ca-certificates.crt',
  '/etc/ssl/cert.pem',
  '/etc/pki/tls/certs/ca-bundle.crt',
  '/opt/homebrew/etc/openssl@3/cert.pem',
]

/**
 * The complete environment of a PostgreSQL program.
 *
 * Connection details are only ever passed this way. PostgreSQL takes these
 * variables literally, whereas a database name on the command line is parsed as
 * a connection string and could point the program at another server. The app's
 * own environment, which holds secrets, is not passed on.
 */
export function pgEnv(target: PgTarget, dataDir: string): PgEnv {
  const env: PgEnv = {
    ...baseEnv(),
    PGHOST: target.host,
    PGPORT: String(target.port),
    PGDATABASE: target.dbname,
    PGUSER: target.username,
    PGSSLMODE: target.sslMode,
    PGCONNECT_TIMEOUT: '15',
    PGAPPNAME: 'Postgres Backup',
    PGGSSENCMODE: 'disable',
  }
  if (target.password) env.PGPASSWORD = target.password
  if (target.sslMode === 'verify-full') {
    const bundle = target.sslRootCert
      ? certificateFile(target.sslRootCert, dataDir)
      : SYSTEM_CERTIFICATES.find((path) => existsSync(path))
    if (!bundle) {
      throw new AppError(422, 'no-certificates', 'This machine has no list of trusted certificates.', {
        hint: 'Paste the certificate of your database provider in the connection settings.',
      })
    }
    env.PGSSLROOTCERT = bundle
  }
  return env
}

export function baseEnv(): PgEnv {
  return {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    // English messages, so that they can be recognised and explained.
    LC_ALL: 'C',
    // Never pick up someone's ~/.pgpass, ~/.pg_service.conf or ~/.psqlrc.
    HOME: '/nonexistent',
    PGPASSFILE: '/dev/null',
    PGSERVICEFILE: '/dev/null',
  }
}

/** libpq wants a file. A CA certificate is public, so it can simply be kept in the data folder. */
function certificateFile(pem: string, dataDir: string): string {
  const dir = join(dataDir, 'certificates')
  const path = join(dir, `${sha256(pem)}.pem`)
  if (!existsSync(path)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeFileSync(path, pem, { mode: 0o600 })
  }
  return path
}

/** Quotes a name for SQL. */
export const quoteIdent = (name: string): string => `"${name.replaceAll('"', '""')}"`
