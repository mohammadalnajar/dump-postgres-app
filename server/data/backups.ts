import { closeSync, existsSync, mkdirSync, openSync } from 'node:fs'
import { rm, statfs, writeFile } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import type { DumpOptions } from '../../shared/schemas.ts'
import type { Backup, BackupContents, Page, Verification, VerificationDetail } from '../../shared/types.ts'
import type { Db } from '../db/index.ts'
import { parseCursor, toPage } from '../db/page.ts'
import { notFound } from '../lib/errors.ts'
import type { ArchiveSource } from '../pg/archive.ts'

export interface BackupRow {
  id: string
  database_id: string | null
  database_name: string
  schedule_id: string | null
  schedule_name: string | null
  run_id: string | null
  origin: Backup['origin']
  /** Relative to the backup folder. */
  path: string
  local: number
  format: Backup['format']
  compression: string
  encrypted: number
  size_bytes: number
  sha256: string | null
  server_version: string | null
  tool_version: string | null
  encoding: string | null
  contents: string | null
  pinned: number
  note: string | null
  verification: Verification
  verification_detail: string | null
  verified_at: number | null
  offsite_key: string | null
  offsite_at: number | null
  created_at: number
}

export interface BackupFilter {
  databaseId?: string
  /** Matches the file name, the database or the note. */
  search?: string
  before?: string
  limit: number
}

/** The record of every backup file, and the only code that turns a record into a path on disk. */
export class Backups {
  readonly #db: Db
  readonly dir: string

  constructor(db: Db, dir: string) {
    this.#db = db
    this.dir = resolve(dir)
  }

  insert(row: BackupRow): void {
    this.#db.insert('backups', { ...row })
  }

  update(id: string, changes: Partial<Omit<BackupRow, 'id'>>): void {
    this.#db.update('backups', id, changes)
  }

  find(id: string): BackupRow | undefined {
    return this.#db.get<BackupRow>('SELECT * FROM backups WHERE id = ?', id)
  }

  require(id: string): BackupRow {
    const row = this.find(id)
    if (!row) throw notFound('This backup')
    return row
  }

  list(filter: BackupFilter): Page<Backup> {
    const where = ['(created_at, id) < (?, ?)']
    const params: (string | number)[] = parseCursor(filter.before)
    if (filter.databaseId) {
      where.push('database_id = ?')
      params.push(filter.databaseId)
    }
    if (filter.search) {
      const pattern = `%${filter.search.replace(/[\\%_]/g, '\\$&')}%`
      where.push("(path LIKE ? ESCAPE '\\' OR database_name LIKE ? ESCAPE '\\' OR note LIKE ? ESCAPE '\\')")
      params.push(pattern, pattern, pattern)
    }
    const rows = this.#db.all<BackupRow>(
      `SELECT * FROM backups WHERE ${where.join(' AND ')} ORDER BY created_at DESC, id DESC LIMIT ?`,
      ...params,
      filter.limit + 1,
    )
    return toPage(rows, filter.limit, toBackup)
  }

  forSchedule(scheduleId: string): BackupRow[] {
    return this.#db.all('SELECT * FROM backups WHERE schedule_id = ? ORDER BY created_at DESC', scheduleId)
  }

  forDatabase(databaseId: string): BackupRow[] {
    return this.#db.all('SELECT * FROM backups WHERE database_id = ? ORDER BY created_at DESC', databaseId)
  }

  newest(databaseId: string): BackupRow | undefined {
    return this.#db.get(
      'SELECT * FROM backups WHERE database_id = ? ORDER BY created_at DESC LIMIT 1',
      databaseId,
    )
  }

  newestOfSchedule(scheduleId: string): BackupRow | undefined {
    return this.#db.get(
      'SELECT * FROM backups WHERE schedule_id = ? ORDER BY created_at DESC LIMIT 1',
      scheduleId,
    )
  }

  madeAfter(databaseId: string, time: number): BackupRow[] {
    return this.#db.all(
      'SELECT * FROM backups WHERE database_id = ? AND created_at > ? ORDER BY created_at DESC',
      databaseId,
      time,
    )
  }

  /** The size of the last backup with the same contents. One without rows says nothing about a full one. */
  lastSize(databaseId: string, options: DumpOptions): number | undefined {
    return this.#db.get<{ size_bytes: number }>(
      `SELECT size_bytes FROM backups
       WHERE database_id = ? AND json_extract(contents, '$.options') = json(?)
       ORDER BY created_at DESC LIMIT 1`,
      databaseId,
      JSON.stringify(options),
    )?.size_bytes
  }

  withLocalFile(): BackupRow[] {
    return this.#db.all('SELECT * FROM backups WHERE local = 1')
  }

  withoutLocalFile(): BackupRow[] {
    return this.#db.all('SELECT * FROM backups WHERE local = 0')
  }

  withOffsiteCopy(): BackupRow[] {
    return this.#db.all('SELECT * FROM backups WHERE offsite_key IS NOT NULL')
  }

  knownPaths(): Set<string> {
    return new Set(this.#db.all<{ path: string }>('SELECT path FROM backups').map((row) => row.path))
  }

  knownOffsiteKeys(): Set<string> {
    const rows = this.#db.all<{ key: string }>(
      'SELECT offsite_key AS key FROM backups WHERE offsite_key IS NOT NULL',
    )
    return new Set(rows.map((row) => row.key))
  }

  isPathTaken(path: string): boolean {
    return this.#db.get('SELECT 1 FROM backups WHERE path = ?', path) !== undefined
  }

  totals(databaseId?: string): { count: number; bytes: number } {
    const where = databaseId ? 'WHERE database_id = ? AND local = 1' : 'WHERE local = 1'
    return this.#db.get<{ count: number; bytes: number }>(
      `SELECT count(*) AS count, coalesce(sum(size_bytes), 0) AS bytes FROM backups ${where}`,
      ...(databaseId ? [databaseId] : []),
    )!
  }

  /** Sizes of the last good backups made in the same way, to notice one that is suddenly much smaller. */
  recentSizes(backup: BackupRow, limit = 5): number[] {
    return this.#db
      .all<{ size_bytes: number }>(
        `SELECT size_bytes FROM backups
         WHERE schedule_id = ? AND id <> ? AND verification <> 'failed' AND encrypted = ?
           AND json_extract(contents, '$.options') = json_extract(?, '$.options')
         ORDER BY created_at DESC LIMIT ?`,
        backup.schedule_id,
        backup.id,
        backup.encrypted,
        backup.contents,
        limit,
      )
      .map((row) => row.size_bytes)
  }

  // ── Files ────────────────────────────────────────────────────────────────

  /** The full path of a backup. Refuses anything that would end up outside the backup folder. */
  file(row: Pick<BackupRow, 'path'>): string {
    const path = resolve(this.dir, row.path)
    if (!path.startsWith(this.dir + sep))
      throw new Error(`Refusing a path outside the backup folder: ${row.path}`)
    return path
  }

  /**
   * A new, unused place for a backup: shop/shop_20261223-030000Z.dump
   *
   * Its unfinished file is made at once, which claims the name. Two databases
   * can share a folder ("Shop" and "Shop!") and start in the same second.
   */
  newPath(databaseName: string, extension: string, at: number): string {
    const slug = slugify(databaseName)
    mkdirSync(join(this.dir, slug), { recursive: true, mode: 0o750 })
    const stamp = new Date(at)
      .toISOString()
      .slice(0, 19)
      .replaceAll('-', '')
      .replaceAll(':', '')
      .replace('T', '-')
    for (let copy = 1; ; copy++) {
      const path = `${slug}/${slug}_${stamp}Z${copy === 1 ? '' : `-${copy}`}${extension}`
      if (this.isPathTaken(path) || existsSync(this.file({ path }))) continue
      try {
        closeSync(openSync(partialPath(this.file({ path })), 'wx', 0o600))
        return path
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      }
    }
  }

  relative(path: string): string {
    return relative(this.dir, path).split(sep).join('/')
  }

  source(row: BackupRow, identity: string | null, path = this.file(row)): ArchiveSource {
    return {
      path,
      format: row.format,
      compression: row.compression,
      encrypted: row.encrypted === 1,
      identity,
    }
  }

  async deleteFile(row: BackupRow): Promise<void> {
    const path = this.file(row)
    await rm(path, { force: true })
    await rm(manifestPath(path), { force: true })
  }

  /**
   * A small JSON file next to each backup that says what it is. If the app's
   * own database is ever lost, the folder can still be read by people, and the
   * app finds its backups again.
   */
  async writeManifest(
    row: BackupRow,
    origin: { host: string; port: number; dbname: string } | undefined,
  ): Promise<void> {
    // One by one: the record of a database also holds its user and password.
    const { host = '', port = 0, dbname = '' } = origin ?? {}
    const manifest = {
      about: 'Describes the backup file next to it. Restore with pg_restore (.dump) or psql (.sql).',
      id: row.id,
      createdAt: new Date(row.created_at).toISOString(),
      database: { name: row.database_name, host, port, dbname },
      schedule: row.schedule_name,
      format: row.format,
      compression: row.compression,
      encrypted: row.encrypted === 1,
      sizeBytes: row.size_bytes,
      sha256: row.sha256,
      serverVersion: row.server_version,
      toolVersion: row.tool_version,
      encoding: row.encoding,
      contents: readContents(row),
    }
    await writeFile(manifestPath(this.file(row)), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 })
  }

  async disk(): Promise<{ free: number; total: number } | null> {
    try {
      const stats = await statfs(this.dir)
      return { free: stats.bavail * stats.bsize, total: stats.blocks * stats.bsize }
    } catch {
      return null
    }
  }
}

/** Where a backup is written, until it has been read back. */
export const partialPath = (path: string): string => `${path}.partial`

export const manifestPath = (path: string): string => join(dirname(path), `${basename(path)}.json`)

export function slugify(name: string): string {
  const slug = name
    .normalize('NFKD')
    .replace(/[^\w.-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .toLowerCase()
    .slice(0, 60)
  return slug || 'database'
}

export function contentsOf(
  scan: { tables: number; rows: number | null; extensions: { name: string }[] },
  options?: DumpOptions,
): string {
  const extensions = scan.extensions.map(({ name }) => name)
  return JSON.stringify({
    tables: scan.tables,
    rows: scan.rows,
    extensions,
    options,
  } satisfies BackupContents)
}

export const readContents = (row: Pick<BackupRow, 'contents'>): BackupContents | null =>
  row.contents ? (JSON.parse(row.contents) as BackupContents) : null

/**
 * Whether the backup may refer to things that are not in it, because it has
 * only some of the schemas. Nobody knows that of a file that was made elsewhere.
 */
export function isPartial(row: BackupRow): boolean {
  const options = readContents(row)?.options
  return !options || options.includeSchemas.length + options.excludeSchemas.length > 0
}

export function toBackup(row: BackupRow): Backup {
  return {
    id: row.id,
    databaseId: row.database_id,
    databaseName: row.database_name,
    scheduleId: row.schedule_id,
    scheduleName: row.schedule_name,
    runId: row.run_id,
    origin: row.origin,
    filename: basename(row.path),
    path: row.path,
    local: row.local === 1,
    format: row.format,
    compression: row.compression,
    encrypted: row.encrypted === 1,
    sizeBytes: row.size_bytes,
    sha256: row.sha256,
    serverVersion: row.server_version,
    toolVersion: row.tool_version,
    contents: readContents(row),
    pinned: row.pinned === 1,
    note: row.note,
    verification: row.verification,
    verificationDetail: row.verification_detail
      ? (JSON.parse(row.verification_detail) as VerificationDetail)
      : null,
    verifiedAt: row.verified_at,
    offsiteAt: row.offsite_at,
    createdAt: row.created_at,
  }
}
