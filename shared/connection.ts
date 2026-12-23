import { SSL_MODES, type SslMode } from './schemas.ts'

export interface ParsedConnection {
  host: string
  port: number
  dbname: string
  username: string
  password?: string
  sslMode?: SslMode
}

/**
 * Reads what people copy from a hosting dashboard or a .env file:
 * postgres://user:pass@host:5432/db?sslmode=require, with or without
 * `DATABASE_URL=` or `psql` in front, or the "host=… user=…" form.
 */
export function parseConnectionString(text: string): ParsedConnection | null {
  const value = text
    .trim()
    .replace(/^(export\s+)?[A-Z][A-Z0-9_]*\s*=\s*/, '')
    .replace(/^psql\s+/, '')
    .trim()
    .replace(/^(['"])(.*)\1$/s, '$2')
  if (/^postgres(ql)?(\+\w+)?:\/\//i.test(value)) return parseUrl(value)
  if (/(^|\s)host\s*=/.test(value)) return parseKeywords(value)
  return null
}

function parseUrl(value: string): ParsedConnection | null {
  try {
    // "http" makes the URL parser split user, password, host and port the way we need.
    const url = new URL(value.replace(/^[\w+]+:/i, 'http:'))
    const host = decodeURIComponent(url.hostname.replace(/^\[(.*)\]$/, '$1'))
    return {
      host: url.searchParams.get('host') ?? host,
      port: Number(url.port || url.searchParams.get('port') || 5432) || 5432,
      dbname: decodeURIComponent(url.pathname.slice(1)) || decodeURIComponent(url.username),
      username: decodeURIComponent(url.username),
      password: url.password ? decodeURIComponent(url.password) : undefined,
      sslMode: toSslMode(url.searchParams.get('sslmode')),
    }
  } catch {
    return null
  }
}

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
    password: found.password,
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
