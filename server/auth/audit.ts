import type { AuditEntry, Page } from '../../shared/types.ts'
import type { Db } from '../db/index.ts'
import { log } from '../lib/log.ts'

const KEEP_ENTRIES = 20_000

export interface AuditInput {
  actor: string
  action: string
  target?: string | null
  ip?: string | null
  detail?: string | null
}

/** Who did what, and when. Entries can be read in the app but not changed there. */
export class Audit {
  readonly #db: Db

  constructor(db: Db) {
    this.#db = db
  }

  add(entry: AuditInput): void {
    this.#db.run(
      'INSERT INTO audit (at, actor, action, target, ip, detail) VALUES (?, ?, ?, ?, ?, ?)',
      Date.now(),
      entry.actor,
      entry.action,
      entry.target ?? null,
      entry.ip ?? null,
      entry.detail ?? null,
    )
    log.info(`audit ${entry.action}`, { actor: entry.actor, target: entry.target, ip: entry.ip })
  }

  list(before: number | null, limit: number): Page<AuditEntry> {
    const items = this.#db.all<AuditEntry>(
      'SELECT id, at, actor, action, target, ip, detail FROM audit WHERE id < ? ORDER BY id DESC LIMIT ?',
      before ?? Number.MAX_SAFE_INTEGER,
      limit + 1,
    )
    const more = items.length > limit
    const page = items.slice(0, limit).map((item) => ({ ...item }))
    return { items: page, next: more ? String(page.at(-1)!.id) : null }
  }

  trim(): void {
    this.#db.run('DELETE FROM audit WHERE id <= (SELECT max(id) FROM audit) - ?', KEEP_ENTRIES)
  }
}
