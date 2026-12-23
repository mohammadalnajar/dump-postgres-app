import { SSL_MODES, type SslMode } from './options.ts'

export interface ParsedConnection {
  host: string
  port: number
  dbname: string
  username: string
  password?: string
  sslMode?: SslMode
}

/**
 * Reads what people copy from a hosting dashboard or a .env file: a
 * postgres://user:password@host:5432/database address, with or without
 * `DATABASE_URL=` or `psql` around it, or the "host=… user=…" form.
 */
export function parseConnectionString(text: string): ParsedConnection | null {
  const found = /(.?)(?:jdbc:)?postgres(?:ql)?(?:\+\w+)?:\/\/(.*)$/is.exec(text.trim())
  if (!found) return /(^|\s)host\s*=/.test(text) ? parseKeywords(text) : null
  const [, before = '', rest = ''] = found
  const quote = /['"]/.test(before) ? rest.lastIndexOf(before) : -1
  return parseAddress(quote === -1 ? rest : rest.slice(0, quote))
}

const HOST = String.raw`(?:\[[0-9a-f:.]+\]|[\w.%-]+)(?::\d*)?`
/** host:port,host:port/database?setting=value, and then anything after a space. */
const PLACE = new RegExp(
  String.raw`^(?<host>${HOST})?(?:,${HOST})*(?:/(?<dbname>[^?#@\s]*))?(?:\?(?<query>[^#\s]*))?(?:\s.*)?$`,
  'is',
)

/**
 * The characters / ? # @ in a password should be written as %2F and so on, but
 * in practice they often are not. The official reading comes first. When it
 * makes no sense, the last @ is taken as the end of the password.
 */
function parseAddress(rest: string): ParsedConnection | null {
  const end = rest.search(/[/?#]/)
  const official = (end === -1 ? rest : rest.slice(0, end)).lastIndexOf('@')
  for (const at of new Set([official, rest.lastIndexOf('@')])) {
    const place = PLACE.exec(rest.slice(at + 1))?.groups
    if (!place) continue
    const settings = new Map(
      (place.query ?? '').split('&').map((pair) => {
        const [key = '', ...value] = pair.split('=')
        return [decode(key).toLowerCase(), decode(value.join('='))]
      }),
    )
    const [user = '', ...password] = rest.slice(0, Math.max(at, 0)).split(':')
    const [, host = '', port] = /^(.*?)(?::(\d*))?$/.exec(place.host?.replace(/^\[(.*)\]/, '$1') ?? '') ?? []
    const username = decode(user) || settings.get('user') || ''
    const server = settings.get('host') || decode(host)
    if (!server) continue
    return {
      host: server,
      port: Number(port || settings.get('port')) || 5432,
      dbname: decode(place.dbname ?? '') || settings.get('dbname') || username,
      username,
      password: realPassword(decode(password.join(':')) || settings.get('password')),
      sslMode: toSslMode(settings.get('sslmode')),
    }
  }
  return null
}

/** A % that does not belong to a code shows that the text was never encoded. */
function decode(text: string): string {
  try {
    return decodeURIComponent(text)
  } catch {
    return text
  }
}

/** Dashboards put [YOUR-PASSWORD] or ******** where the password belongs. */
const realPassword = (text: string | undefined): string | undefined =>
  !text || /^(\[.*password.*\]|<.*password.*>|\*{3,}|•{3,})$/i.test(text) ? undefined : text

function parseKeywords(value: string): ParsedConnection | null {
  const found: Record<string, string> = {}
  for (const match of value.matchAll(/(\w+)\s*=\s*(?:'((?:[^'\\]|\\.)*)'|(\S+))/g)) {
    found[match[1]!.toLowerCase()] = match[2]?.replace(/\\(.)/g, '$1') ?? match[3] ?? ''
  }
  if (!found.host) return null
  const username = found.user ?? ''
  return {
    host: found.host,
    port: Number(found.port ?? 5432) || 5432,
    dbname: found.dbname ?? username,
    username,
    password: realPassword(found.password),
    sslMode: toSslMode(found.sslmode),
  }
}

function toSslMode(value: string | null | undefined): SslMode | undefined {
  if (value === 'verify-ca') return 'verify-full'
  if (value === 'allow') return 'prefer'
  return SSL_MODES.find((mode) => mode === value)
}

export interface ConnectionAdvice {
  message: string
  /** Applied to the form when the person accepts the suggestion. */
  fix?: { label: string; host?: string; port?: number }
}

/** Points out hosts that are known to break pg_dump, before anyone runs into it. */
export function connectionAdvice(host: string, port: number, inContainer: boolean): ConnectionAdvice | null {
  const name = host.trim().toLowerCase()
  if (/^ep-[\w-]+-pooler\..*neon\.tech$/.test(name)) {
    const direct = name.replace('-pooler.', '.')
    return {
      message: 'This is Neon’s pooled address. Backups need the direct one.',
      fix: { label: 'Use the direct address', host: direct },
    }
  }
  if (name.endsWith('.pooler.supabase.com') && port === 6543) {
    return {
      message: 'Port 6543 is Supabase’s transaction pooler, which cannot make backups. Port 5432 can.',
      fix: { label: 'Use port 5432', port: 5432 },
    }
  }
  if (inContainer && (name === 'localhost' || name === '127.0.0.1' || name === '::1')) {
    return {
      message:
        'This app runs in a container, where “localhost” means the container itself. For a database on the same machine use host.docker.internal; for one in another container use its container name.',
      fix: { label: 'Use host.docker.internal', host: 'host.docker.internal' },
    }
  }
  return null
}
