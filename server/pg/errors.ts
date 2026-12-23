import { SSL_LABELS, type SslMode } from '../../shared/options.ts'
import type { RunError } from '../../shared/types.ts'
import { AppError, errorMessage } from '../lib/errors.ts'
import { inContainer } from '../lib/system.ts'
import type { PgTarget } from './connection.ts'
import { PgProcessError } from './process.ts'
import { errorIn } from './restore-errors.ts'

export interface ErrorContext {
  host?: string
  port?: number
  username?: string
  sslMode?: SslMode
  inContainer: boolean
}

export const contextOf = ({ host, port, username, sslMode }: PgTarget): ErrorContext => ({
  host,
  port,
  username,
  sslMode,
  inContainer,
})

export interface Explained extends RunError {
  /** Whether trying again later could help. */
  retry: boolean
}

interface Rule {
  code: string
  test: RegExp
  message: (found: RegExpExecArray, context: ErrorContext) => string
  hint?: (found: RegExpExecArray, context: ErrorContext) => string | undefined
  /** False for mistakes that stay wrong until somebody fixes them. */
  retry?: boolean
}

const isLocal = (host = '') => /^(localhost|127\.|::1|0\.0\.0\.0)/.test(host)
const place = (context: ErrorContext) =>
  `${context.host ?? 'the server'}${context.port ? `:${context.port}` : ''}`

const LOCALHOST_HINT =
  'This app runs in a container, where “localhost” means the container itself. Use host.docker.internal for a database on the same machine, or the container name for one in another container.'

/** The line for pg_hba.conf that lets this user in from this address. */
function accessRule(address: string, username: string, context: ErrorContext): string {
  // Docker gives a container another address each time it is made, so its whole network has to get in.
  const isDocker = context.inContainer && /^172\.(1[6-9]|2\d|3[01])\./.test(address)
  const range = isDocker ? '172.16.0.0/12' : `${address}/${address.includes(':') ? 128 : 32}`
  return `host all ${/^\w+$/.test(username) ? username : `"${username}"`} ${range} scram-sha-256`
}

/** What PostgreSQL says, and what a person can do about it. The first match wins. */
const RULES: Rule[] = [
  {
    code: 'no-tools',
    test: /spawn \S+ ENOENT/,
    message: () => 'A PostgreSQL program is missing on this server.',
    hint: () => 'Reinstall the PostgreSQL client tools, then restart this app so that it finds them.',
    retry: false,
  },
  {
    code: 'host-not-found',
    test: /could not translate host name "([^"]*)" to address/,
    message: (found) => `The host “${found[1]}” cannot be found.`,
    hint: (_, context) =>
      context.inContainer
        ? 'Check the spelling. A container name only works when both containers share a Docker network.'
        : 'Check the spelling and your DNS.',
  },
  {
    code: 'refused',
    test: /(?:\((172\.[\d.]+)\), port \d+ failed: )?Connection refused/,
    message: (_, context) => `Nothing accepts connections at ${place(context)}.`,
    hint: (found, context) => {
      if (context.inContainer && isLocal(context.host)) return LOCALHOST_HINT
      if (context.host === 'host.docker.internal') {
        return `Check the port, and that PostgreSQL is running on this machine. On Linux it only listens to programs outside Docker at first: put listen_addresses = 'localhost,${found[1] ?? '172.17.0.1'}' in postgresql.conf and restart it.`
      }
      return 'Check the host and port, and that PostgreSQL is running and listens on that address (listen_addresses).'
    },
  },
  {
    code: 'timeout',
    test: /timeout expired|Connection timed out|Operation timed out|No route to host|Network is unreachable/,
    message: (_, context) => `There is no answer from ${place(context)}.`,
    hint: () =>
      'A firewall usually causes this. Allow the address of this server in your database’s network settings.',
  },
  {
    code: 'not-allowed',
    test: /no pg_hba\.conf entry for host "([^"]*)", user "([^"]*)", database "([^"]*)"/,
    message: (found) => `The server does not let “${found[2]}” connect to “${found[3]}” from ${found[1]}.`,
    hint: ([, address = '', username = ''], context) => {
      const advice = `add this line to pg_hba.conf on the database server and reload it: ${accessRule(address, username, context)}`
      return context.sslMode === 'disable'
        ? `It may only accept encrypted connections, so allow those in the connection settings. If that does not help, ${advice}`
        : `To allow it, ${advice}`
    },
    retry: false,
  },
  {
    code: 'wrong-password',
    test: /password authentication failed for user "([^"]*)"/,
    message: (found) => `The password for “${found[1]}” is not correct.`,
    hint: () => 'Enter it again in the connection settings.',
    retry: false,
  },
  {
    code: 'password-missing',
    test: /no password supplied/,
    message: () => 'The server asks for a password, and none is saved.',
    hint: () => 'Add the password in the connection settings.',
    retry: false,
  },
  {
    code: 'pooler',
    test: /unsupported startup parameter|bouncer|Tenant or user not found|prepared statement .* does not exist/i,
    message: () => 'This looks like a connection pooler, not the database itself.',
    hint: () =>
      'Backups need a direct connection. Use the direct host and port from your provider’s dashboard.',
    retry: false,
  },
  {
    code: 'database-missing',
    test: /database "([^"]*)" does not exist/,
    message: (found) => `There is no database called “${found[1]}” on this server.`,
    hint: () => 'Names are case-sensitive. Check it in the connection settings.',
    retry: false,
  },
  {
    code: 'create-denied',
    test: /permission denied to create database/,
    message: (_, context) => `The user “${context.username ?? ''}” may not create databases.`,
    hint: (_, context) =>
      `Run this on the server as an administrator: ALTER ROLE "${context.username ?? 'your_user'}" CREATEDB;`,
    retry: false,
  },
  {
    code: 'database-exists',
    test: /database "([^"]*)" already exists/,
    message: (found) => `A database called “${found[1]}” already exists.`,
    hint: () => 'Choose another name for the new database.',
    retry: false,
  },
  {
    code: 'depended-on',
    test: /cannot drop (.+) because other objects depend on it/,
    message: (found) => `Something in the database that is not in the backup depends on ${found[1]}.`,
    hint: () => 'Restore into a new database instead.',
    retry: false,
  },
  {
    code: 'ownership',
    test: /must be (?:member of role|able to SET ROLE) "([^"]*)"/,
    message: (found, context) =>
      `The user “${context.username ?? ''}” may not hand over objects to “${found[1]}”.`,
    hint: () => 'Restore without owners and access rights, or use a connection with administrator rights.',
    retry: false,
  },
  {
    code: 'extension-denied',
    test: /permission denied to create extension "([^"]*)"/,
    message: (found, context) =>
      `The user “${context.username ?? ''}” may not add the extension ${found[1]}.`,
    hint: () => 'Use a connection with administrator rights for this restore.',
    retry: false,
  },
  {
    code: 'extension-missing',
    test: /extension "([^"]*)" is not available|could not open extension control file ".*\/([^/"]+)\.control"/,
    message: (found) =>
      `The server does not have the extension ${found[1] ?? found[2]}, which the backup needs.`,
    hint: () => 'Install it on that server first, or restore on a server that has it.',
    retry: false,
  },
  {
    code: 'tablespace-missing',
    test: /tablespace "([^"]*)" does not exist/,
    message: (found) => `The server has no tablespace called “${found[1]}”.`,
    hint: () => 'Restore without owners and access rights, which also ignores tablespaces.',
    retry: false,
  },
  {
    code: 'archive-too-new',
    test: /unsupported version \(([\d.]+)\) in file header/,
    message: () => 'The backup was written by a newer PostgreSQL than the tools in this app.',
    hint: () => 'Update this app to a version that supports it.',
    retry: false,
  },
  {
    code: 'role-missing',
    test: /role "([^"]*)" does not exist/,
    message: (found) => `There is no user called “${found[1]}” on this server.`,
    hint: () =>
      'Backups do not contain users. Create the user first, or restore without owners and access rights.',
    retry: false,
  },
  {
    code: 'tls-unavailable',
    test: /server does not support SSL/,
    message: () => 'Encryption is required, but this server does not offer it.',
    hint: () =>
      `Turn on SSL on the database server. If the network between them is private, you can also choose “${SSL_LABELS.prefer}” in the connection settings.`,
    retry: false,
  },
  {
    code: 'tls-untrusted',
    test: /certificate verify failed|does not match host name|root certificate file .* does not exist|self-signed certificate/,
    message: () => 'The certificate of the server could not be verified.',
    hint: () =>
      `Paste the CA certificate of your provider in the connection settings. Or choose “${SSL_LABELS.require}” there, which does not check who is on the other side.`,
    retry: false,
  },
  {
    code: 'row-security',
    test: /query would be affected by row-level security policy for table "([^"]*)"/,
    message: (found) =>
      `Row-level security hides rows of “${found[1]}” from this user, so the backup would be incomplete.`,
    hint: (_, context) =>
      `Run this on the server as an administrator: ALTER ROLE "${context.username ?? 'your_user'}" BYPASSRLS;`,
    retry: false,
  },
  {
    code: 'permission',
    test: /permission denied for (?:table|schema|sequence|relation|view|large object|foreign server|function) ([^\s:]+)/,
    message: (found, context) => `The user “${context.username ?? ''}” may not read ${found[1]}.`,
    hint: (_, context) =>
      `Run this on the server as an administrator (PostgreSQL 14 and newer): GRANT pg_read_all_data TO "${context.username ?? 'your_user'}";`,
    retry: false,
  },
  {
    code: 'server-too-new',
    test: /server version mismatch/,
    message: () => 'The PostgreSQL server is newer than the tools in this app.',
    hint: () => 'Update this app to a version that supports your server.',
    retry: false,
  },
  {
    code: 'locked',
    test: /canceling statement due to lock timeout|could not obtain lock on relation/,
    message: () => 'A table stayed locked by something else for more than a minute.',
    hint: () =>
      'A migration or a long transaction usually causes this. Try again, or run the backup at a quieter time.',
  },
  {
    code: 'standby-conflict',
    test: /conflict with recovery/,
    message: () => 'The replica stopped the backup to keep up with its primary.',
    hint: () => 'Set hot_standby_feedback = on on the replica, or back up the primary.',
  },
  {
    code: 'busy',
    test: /too many connections|too many clients|remaining connection slots/,
    message: () => 'The server has no free connections.',
    hint: () => 'Try again later, or raise max_connections on the server.',
  },
  {
    code: 'starting',
    test: /the database system is (starting up|shutting down|in recovery mode|not yet accepting connections)/,
    message: () => 'The database server is starting or stopping.',
    hint: () => 'Try again in a minute.',
  },
  {
    code: 'in-use',
    test: /is being accessed by other users/,
    message: () => 'Other programs are connected to this database.',
    hint: () => 'Stop them first, or restore into a new database.',
    retry: false,
  },
  {
    code: 'too-many-locks',
    test: /max_locks_per_transaction/,
    message: () => 'The server cannot lock this many tables at once.',
    hint: () => 'Raise max_locks_per_transaction on the server (256 is usually enough) and restart it.',
    retry: false,
  },
  {
    code: 'nothing-selected',
    test: /no matching (schema|table|extension)s were found(?: for pattern "(.*)")?/,
    message: ([, what, name]) =>
      name
        ? `There is no ${what} “${name.replace(/^"|"$/g, '').replaceAll('""', '"')}” in this database.`
        : `None of the chosen ${what}s exists in this database.`,
    hint: () => 'Check the selection in the backup settings. A schema may have been renamed or removed.',
    retry: false,
  },
  {
    code: 'disk-full',
    test: /No space left on device|ENOSPC|disk quota exceeded/i,
    message: () => 'The disk is full.',
    hint: () => 'Delete old backups or keep fewer of them, then try again.',
  },
  {
    code: 'connection-lost',
    test: /server closed the connection unexpectedly|connection has been closed unexpectedly|could not receive data from server|Connection reset by peer|connection to server was lost|terminating connection/,
    message: () => 'The connection to the database was lost along the way.',
    hint: () => 'The server may have restarted, or a network device closed the connection. Try again.',
  },
]

/** Turns any failure into something a person can act on. The raw text stays available in the run log. */
export function explain(error: unknown, context: ErrorContext): Explained {
  if (error instanceof AppError) {
    return { code: error.code, message: error.message, hint: error.hint, retry: error.status >= 500 }
  }
  const text = error instanceof PgProcessError ? error.stderr || error.message : errorMessage(error)
  for (const rule of RULES) {
    const found = rule.test.exec(text)
    if (!found) continue
    return {
      code: rule.code,
      message: rule.message(found, context),
      hint: rule.hint?.(found, context),
      retry: rule.retry ?? true,
    }
  }
  return {
    code: 'unknown',
    message: firstErrorLine(text) || 'Something went wrong.',
    hint: 'The log below has the complete message.',
    retry: true,
  }
}

function firstErrorLine(text: string): string {
  const lines = text.split('\n').filter((line) => line.trim())
  const found = lines.map(errorIn).find((error) => error !== null)
  if (found) return found.slice(0, 300)
  const line = lines.find((candidate) => /\b(error|fatal|panic)\b:/i.test(candidate)) ?? lines.at(-1) ?? ''
  return line
    .replace(/^(pg_dump|pg_restore|psql|initdb|postgres)(:<stdin>:\d+)?: ?/, '')
    .replace(/^(error|fatal|panic): */i, '')
    .trim()
    .slice(0, 300)
}
