import type { DeviceSession } from '../../shared/types.ts'
import type { Config } from '../config.ts'
import type { Db } from '../db/index.ts'
import { randomToken, sha256 } from '../lib/crypto.ts'
import { newId } from '../lib/ids.ts'

const SECOND_FACTOR_WINDOW = 10 * 60_000
/** How long a password entry counts for sensitive actions. */
const CONFIRMED_FOR = 10 * 60_000
const TOUCH_EVERY = 60_000

export interface Session {
  id: string
  user_id: string
  stage: 'second-factor' | 'full'
  created_at: number
  seen_at: number
  confirmed_at: number
  ip: string
  user_agent: string
}

export interface Visitor {
  ip: string
  userAgent: string
}

/** Sessions live in the database. Only a hash of the cookie is stored, so a leaked copy is useless. */
export class Sessions {
  readonly #db: Db
  readonly #config: Config

  constructor(db: Db, config: Config) {
    this.#db = db
    this.#config = config
  }

  /** Returns the token for the cookie. It is not stored anywhere. */
  create(userId: string, stage: Session['stage'], visitor: Visitor, now = Date.now()): string {
    this.removeExpired(now)
    const token = randomToken()
    this.#db.insert('sessions', {
      id: newId('ses'),
      token_hash: sha256(token),
      user_id: userId,
      stage,
      created_at: now,
      seen_at: now,
      confirmed_at: now,
      ip: visitor.ip,
      user_agent: visitor.userAgent.slice(0, 400),
    })
    return token
  }

  /** `active` is false for requests that the page makes by itself, which must not keep a session alive. */
  find(token: string, active = true, now = Date.now()): Session | undefined {
    const session = this.#db.get<Session>('SELECT * FROM sessions WHERE token_hash = ?', sha256(token))
    if (!session) return undefined
    if (this.#expired(session, now)) {
      this.remove(session.id)
      return undefined
    }
    if (active && now - session.seen_at > TOUCH_EVERY)
      this.#db.update('sessions', session.id, { seen_at: now })
    return session
  }

  #expired(session: Session, now: number): boolean {
    if (session.stage === 'second-factor') return now - session.created_at > SECOND_FACTOR_WINDOW
    return (
      now - session.seen_at > this.#config.sessionIdleMs ||
      now - session.created_at > this.#config.sessionMaxMs
    )
  }

  confirm(session: Session, now = Date.now()): void {
    this.#db.update('sessions', session.id, { confirmed_at: now })
  }

  isConfirmed(session: Session, now = Date.now()): boolean {
    return now - session.confirmed_at < CONFIRMED_FOR
  }

  list(userId: string, currentId: string): DeviceSession[] {
    this.removeExpired()
    return this.#db
      .all<Session>(
        "SELECT * FROM sessions WHERE user_id = ? AND stage = 'full' ORDER BY seen_at DESC",
        userId,
      )
      .map((row) => ({
        id: row.id,
        current: row.id === currentId,
        createdAt: row.created_at,
        seenAt: row.seen_at,
        ip: row.ip,
        userAgent: row.user_agent,
      }))
  }

  remove(id: string): boolean {
    return this.#db.run('DELETE FROM sessions WHERE id = ?', id) > 0
  }

  removeOthers(userId: string, keepId: string | null): number {
    return this.#db.run('DELETE FROM sessions WHERE user_id = ? AND id IS NOT ?', userId, keepId)
  }

  removeExpired(now = Date.now()): void {
    this.#db.run(
      `DELETE FROM sessions WHERE seen_at < ? OR created_at < ?
         OR (stage = 'second-factor' AND created_at < ?)`,
      now - this.#config.sessionIdleMs,
      now - this.#config.sessionMaxMs,
      now - SECOND_FACTOR_WINDOW,
    )
  }
}
