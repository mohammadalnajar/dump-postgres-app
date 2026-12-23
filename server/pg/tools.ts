import { execFile } from 'node:child_process'
import { existsSync, globSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { AppError } from '../lib/errors.ts'

const run = promisify(execFile)

/** One installed PostgreSQL version. */
export interface PgTools {
  major: number
  /** For example "17.6". */
  version: string
  dir: string
  /** Has a complete server as well, which test restores need. */
  server: boolean
}

const PLACES = [
  '/opt/pg/*/bin',
  '/usr/lib/postgresql/*/bin',
  '/usr/pgsql-*/bin',
  '/usr/libexec/postgresql*',
  '/opt/homebrew/opt/postgresql@*/bin',
  '/opt/homebrew/opt/libpq/bin',
  '/usr/local/opt/postgresql@*/bin',
  '/usr/local/opt/libpq/bin',
  '/Applications/Postgres.app/Contents/Versions/*/bin',
]

/**
 * The PostgreSQL client tools that are installed here. pg_dump refuses to work
 * with a server that is newer than itself, so several versions can sit side by
 * side and each job picks the one that fits.
 */
export class Toolbox {
  /** Oldest first. */
  readonly all: PgTools[]

  constructor(tools: PgTools[]) {
    this.all = [...tools].sort((a, b) => a.major - b.major)
  }

  static async discover(extraDirs: string[] = [], path = process.env.PATH ?? ''): Promise<Toolbox> {
    const dirs = new Set([...extraDirs, ...globSync(PLACES), ...path.split(':').filter(Boolean)])
    const byMajor = new Map<number, PgTools>()
    for (const dir of dirs) {
      const tools = await inspect(dir)
      const known = tools && byMajor.get(tools.major)
      // Prefer an installation that can also run a server; otherwise the first one found wins.
      if (tools && (!known || (tools.server && !known.server))) byMajor.set(tools.major, tools)
    }
    return new Toolbox([...byMajor.values()])
  }

  get newest(): PgTools {
    const tools = this.all.at(-1)
    if (!tools) {
      throw new AppError(503, 'no-tools', 'The PostgreSQL client tools are not installed on this server.', {
        hint: 'Install pg_dump, pg_restore and psql, or use the Docker image, which includes them.',
      })
    }
    return tools
  }

  /** The oldest tools that still understand this server, to keep the backup as compatible as possible. */
  forServer(major: number): PgTools {
    const tools = this.all.find((candidate) => candidate.major >= major)
    if (tools) return tools
    throw new AppError(
      422,
      'server-too-new',
      `The server runs PostgreSQL ${major}, but the newest pg_dump here is version ${this.newest.major}.`,
      { hint: `Update this app, or install the PostgreSQL ${major} client tools next to it.` },
    )
  }

  /** pg_restore reads archives of its own version and older ones. */
  forArchive(major: number | null): PgTools {
    return this.all.find((candidate) => major !== null && candidate.major >= major) ?? this.newest
  }

  /** The newest complete server, for test restores. */
  get sandbox(): PgTools | undefined {
    return this.all.findLast((tools) => tools.server)
  }
}

async function inspect(dir: string): Promise<PgTools | undefined> {
  if (!['pg_dump', 'pg_restore', 'psql'].every((name) => existsSync(join(dir, name)))) return undefined
  try {
    const { stdout } = await run(join(dir, 'pg_dump'), ['--version'], { timeout: 5000, env: { PATH: dir } })
    const version = /\s(\d+(?:\.\d+)*)/.exec(stdout)?.[1]
    if (!version) return undefined
    return {
      major: Number.parseInt(version, 10),
      version,
      dir,
      server: ['initdb', 'postgres'].every((name) => existsSync(join(dir, name))),
    }
  } catch {
    return undefined
  }
}

export const majorOf = (version: string | null | undefined): number | null => {
  const major = Number.parseInt(version ?? '', 10)
  return Number.isNaN(major) ? null : major
}
