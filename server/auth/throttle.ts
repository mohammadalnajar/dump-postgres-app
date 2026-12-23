import type { Db } from '../db/index.ts'

const MINUTE = 60_000
const FORGET_AFTER = 24 * 60 * MINUTE

interface Rule {
  /** Wrong attempts that are free before waiting starts. */
  free: number
  longestWait: number
}

// The address rule stops guessing. The account rule only slows down an attack
// from many addresses, and stays short so that nobody can lock the owner out.
const RULES = {
  address: { free: 5, longestWait: 60 * MINUTE },
  account: { free: 20, longestWait: 5 * MINUTE },
} satisfies Record<string, Rule>

type Scope = keyof typeof RULES

/** Counts wrong passwords and codes in the database, so a restart does not reset them. */
export class Throttle {
  readonly #db: Db

  constructor(db: Db) {
    this.#db = db
  }

  /** Milliseconds to wait before the next attempt is accepted; 0 when it is fine now. */
  wait(keys: [Scope, string][], now = Date.now()): number {
    let wait = 0
    for (const [scope, value] of keys) {
      const row = this.#db.get<{ blocked_until: number }>(
        'SELECT blocked_until FROM throttle WHERE key = ?',
        `${scope}:${value}`,
      )
      if (row) wait = Math.max(wait, row.blocked_until - now)
    }
    return wait
  }

  fail(keys: [Scope, string][], now = Date.now()): void {
    this.#db.tx(() => {
      this.#db.run('DELETE FROM throttle WHERE updated_at < ?', now - FORGET_AFTER)
      for (const [scope, value] of keys) {
        const key = `${scope}:${value}`
        const row = this.#db.get<{ failures: number }>('SELECT failures FROM throttle WHERE key = ?', key)
        const failures = (row?.failures ?? 0) + 1
        const extra = failures - RULES[scope].free
        // 30 s, 1 min, 2 min, 4 min … up to the longest wait.
        const pause = extra < 0 ? 0 : Math.min(RULES[scope].longestWait, 30_000 * 2 ** Math.min(extra, 20))
        this.#db.run(
          `INSERT INTO throttle (key, failures, blocked_until, updated_at) VALUES (?, ?, ?, ?)
           ON CONFLICT (key) DO UPDATE SET failures = excluded.failures,
             blocked_until = excluded.blocked_until, updated_at = excluded.updated_at`,
          key,
          failures,
          now + pause,
          now,
        )
      }
    })
  }

  clear(keys: [Scope, string][]): void {
    for (const [scope, value] of keys) this.#db.run('DELETE FROM throttle WHERE key = ?', `${scope}:${value}`)
  }

  clearAll(): void {
    this.#db.run('DELETE FROM throttle')
  }
}
