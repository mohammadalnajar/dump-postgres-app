import type { DatabaseInput } from '../../shared/schemas.ts'
import type { Db } from '../db/index.ts'
import type { SecretBox } from '../lib/crypto.ts'
import { AppError, notFound } from '../lib/errors.ts'
import { newId } from '../lib/ids.ts'
import type { PgTarget } from '../pg/connection.ts'

export interface DatabaseRow {
  id: string
  name: string
  host: string
  port: number
  dbname: string
  username: string
  password: string | null
  ssl_mode: PgTarget['sslMode']
  ssl_root_cert: string | null
  server_version: string | null
  size_bytes: number | null
  created_at: number
  updated_at: number
}

/** Saved connections. Passwords are encrypted, and only `target()` ever decrypts them. */
export class Databases {
  readonly #db: Db
  readonly #box: SecretBox

  constructor(db: Db, box: SecretBox) {
    this.#db = db
    this.#box = box
  }

  list(): DatabaseRow[] {
    return this.#db.all<DatabaseRow>('SELECT * FROM databases ORDER BY name COLLATE NOCASE')
  }

  find(id: string): DatabaseRow | undefined {
    return this.#db.get<DatabaseRow>('SELECT * FROM databases WHERE id = ?', id)
  }

  require(id: string): DatabaseRow {
    const row = this.find(id)
    if (!row) throw notFound('This database')
    return row
  }

  create(input: DatabaseInput): DatabaseRow {
    this.#nameIsFree(input.name, null)
    const id = newId('db')
    const now = Date.now()
    this.#db.insert('databases', {
      id,
      ...this.#columns(input),
      password: this.#seal(id, input.password),
      ssl_root_cert: input.sslRootCert?.trim() || null,
      created_at: now,
      updated_at: now,
    })
    return this.require(id)
  }

  update(id: string, input: DatabaseInput): DatabaseRow {
    const before = this.require(id)
    this.#nameIsFree(input.name, id)
    // A saved password belongs to the server it was entered for. Sending it to
    // another host would let anyone with a session read it there.
    const moved =
      before.host !== input.host || before.port !== input.port || before.username !== input.username
    if (moved && before.password && input.password === undefined) throw passwordAgain()
    this.#db.update('databases', id, {
      ...this.#columns(input),
      ...(input.password === undefined ? {} : { password: this.#seal(id, input.password) }),
      ...(input.sslRootCert === undefined ? {} : { ssl_root_cert: input.sslRootCert.trim() || null }),
      updated_at: Date.now(),
    })
    return this.require(id)
  }

  remove(id: string): void {
    this.#db.run('DELETE FROM databases WHERE id = ?', id)
  }

  remember(id: string, serverVersion: string, sizeBytes: number): void {
    this.#db.update('databases', id, { server_version: serverVersion, size_bytes: sizeBytes })
  }

  /** The connection with its password in the clear, for starting a PostgreSQL program. */
  target(row: DatabaseRow): PgTarget {
    return {
      host: row.host,
      port: row.port,
      dbname: row.dbname,
      username: row.username,
      password: row.password ? this.#box.open(row.password, passwordContext(row.id)) : null,
      sslMode: row.ssl_mode,
      sslRootCert: row.ssl_root_cert,
    }
  }

  /** Details from a form, completed with saved secrets when the form leaves them out. */
  targetFromForm(input: Omit<DatabaseInput, 'name'>, id: string | undefined): PgTarget {
    const saved = id ? this.require(id) : undefined
    let password = input.password || null
    if (saved?.password && input.password === undefined) {
      if (saved.host !== input.host || saved.port !== input.port || saved.username !== input.username) {
        throw passwordAgain()
      }
      password = this.target(saved).password
    }
    const certificate = input.sslRootCert === undefined ? saved?.ssl_root_cert : input.sslRootCert.trim()
    return { ...input, password, sslRootCert: certificate || null }
  }

  #columns(input: DatabaseInput) {
    return {
      name: input.name,
      host: input.host,
      port: input.port,
      dbname: input.dbname,
      username: input.username,
      ssl_mode: input.sslMode,
    }
  }

  #seal(id: string, password: string | undefined): string | null {
    return password ? this.#box.seal(password, passwordContext(id)) : null
  }

  #nameIsFree(name: string, except: string | null): void {
    if (this.#db.get('SELECT 1 FROM databases WHERE name = ? AND id IS NOT ?', name, except)) {
      const message = 'Another database already has this name.'
      throw new AppError(409, 'name-taken', message, { fields: { name: message } })
    }
  }
}

const passwordContext = (id: string) => `database:${id}:password`

function passwordAgain(): AppError {
  const message = 'Enter the password again, because the host, port or user has changed.'
  return new AppError(422, 'password-needed', message, { fields: { password: message } })
}
