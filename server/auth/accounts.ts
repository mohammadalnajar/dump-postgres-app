import { passwordProblem } from '../../shared/password.ts'
import type { Db } from '../db/index.ts'
import { type SecretBox, sha256 } from '../lib/crypto.ts'
import { AppError } from '../lib/errors.ts'
import { newCode, newId } from '../lib/ids.ts'
import { hashPassword, verifyPassword, wasteTime } from '../lib/password.ts'
import { matchTotp, newTotpSecret } from '../lib/totp.ts'

const RECOVERY_CODES = 10

export interface User {
  id: string
  username: string
  password_hash: string
  totp_secret: string | null
  totp_last_step: number
}

export class Accounts {
  readonly #db: Db
  readonly #box: SecretBox

  constructor(db: Db, box: SecretBox) {
    this.#db = db
    this.#box = box
  }

  any(): boolean {
    return this.#db.get('SELECT 1 FROM users LIMIT 1') !== undefined
  }

  first(): User | undefined {
    return this.#db.get<User>('SELECT * FROM users ORDER BY created_at LIMIT 1')
  }

  byId(id: string): User | undefined {
    return this.#db.get<User>('SELECT * FROM users WHERE id = ?', id)
  }

  byName(username: string): User | undefined {
    return this.#db.get<User>('SELECT * FROM users WHERE username = ?', username)
  }

  /** Creates the first and only account. A second caller gets an error, even at the same moment. */
  async createFirst(username: string, password: string): Promise<User> {
    const problem = passwordProblem(password, username)
    if (problem) throw new AppError(422, 'weak-password', problem, { fields: { password: problem } })
    const hash = await hashPassword(password)
    const id = newId('usr')
    const now = Date.now()
    this.#db.tx(() => {
      if (this.any())
        throw new AppError(409, 'already-set-up', 'This app has already been set up. Sign in instead.')
      this.#db.insert('users', {
        id,
        username,
        password_hash: hash,
        created_at: now,
        password_changed_at: now,
      })
    })
    return this.byId(id)!
  }

  async checkPassword(user: User | undefined, password: string): Promise<boolean> {
    return user ? verifyPassword(password, user.password_hash) : wasteTime(password)
  }

  async setPassword(user: User, password: string): Promise<void> {
    const problem = passwordProblem(password, user.username)
    if (problem) throw new AppError(422, 'weak-password', problem, { fields: { next: problem } })
    const hash = await hashPassword(password)
    this.#db.update('users', user.id, { password_hash: hash, password_changed_at: Date.now() })
  }

  // ── Two-factor ───────────────────────────────────────────────────────────

  /** Starts enrolment. The secret only takes effect once a code from it has been confirmed. */
  proposeTotp(user: User): string {
    const secret = newTotpSecret()
    this.#db.run(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
      `totp-pending:${user.id}`,
      this.#box.seal(secret, `user:${user.id}:totp`),
    )
    return secret
  }

  /** Turns two-factor on and returns fresh recovery codes, or null when the code is wrong. */
  confirmTotp(user: User, code: string): string[] | null {
    const row = this.#db.get<{ value: string }>(
      'SELECT value FROM settings WHERE key = ?',
      `totp-pending:${user.id}`,
    )
    if (!row)
      throw new AppError(409, 'no-enrolment', 'Start again: the setup of two-factor sign-in has expired.')
    const step = matchTotp(this.#box.open(row.value, `user:${user.id}:totp`), code, 0)
    if (step === null) return null
    return this.#db.tx(() => {
      this.#db.update('users', user.id, { totp_secret: row.value, totp_last_step: step })
      this.#db.run('DELETE FROM settings WHERE key = ?', `totp-pending:${user.id}`)
      return this.newRecoveryCodes(user)
    })
  }

  disableTotp(user: User): void {
    this.#db.tx(() => {
      this.#db.update('users', user.id, { totp_secret: null, totp_last_step: 0 })
      this.#db.run('DELETE FROM recovery_codes WHERE user_id = ?', user.id)
    })
  }

  /** Accepts a code from the authenticator app or an unused recovery code. */
  checkSecondFactor(user: User, code: string): 'code' | 'recovery' | null {
    if (!user.totp_secret) return null
    const secret = this.#box.open(user.totp_secret, `user:${user.id}:totp`)
    const step = matchTotp(secret, code, user.totp_last_step)
    if (step !== null) {
      // The WHERE clause makes two requests with the same code race for one row.
      const claimed = this.#db.run(
        'UPDATE users SET totp_last_step = ? WHERE id = ? AND totp_last_step < ?',
        step,
        user.id,
        step,
      )
      return claimed === 1 ? 'code' : null
    }
    const used = this.#db.run(
      'DELETE FROM recovery_codes WHERE user_id = ? AND code_hash = ?',
      user.id,
      hashRecoveryCode(code),
    )
    return used === 1 ? 'recovery' : null
  }

  newRecoveryCodes(user: User): string[] {
    const codes = Array.from({ length: RECOVERY_CODES }, () => newCode(4))
    this.#db.tx(() => {
      this.#db.run('DELETE FROM recovery_codes WHERE user_id = ?', user.id)
      for (const code of codes) {
        this.#db.insert('recovery_codes', { user_id: user.id, code_hash: hashRecoveryCode(code) })
      }
    })
    return codes
  }

  recoveryCodesLeft(user: User): number {
    return this.#db.get<{ n: number }>('SELECT count(*) AS n FROM recovery_codes WHERE user_id = ?', user.id)!
      .n
  }
}

// 16 random characters (76 bits) cannot be guessed offline, so a fast hash is enough here.
const hashRecoveryCode = (code: string) => sha256(code.toLowerCase().replace(/[^a-z0-9]/g, ''))
