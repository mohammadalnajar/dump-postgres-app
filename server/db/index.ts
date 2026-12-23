import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite'
import { migrations } from './migrations.ts'

export type Params = SQLInputValue[]

/** A thin layer over Node's built-in SQLite: typed rows, cached statements, transactions. */
export class Db {
  readonly raw: DatabaseSync
  readonly #statements = new Map<string, StatementSync>()
  #depth = 0

  constructor(path: string) {
    this.raw = new DatabaseSync(path, { timeout: 5000 })
    this.raw.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;')
    this.#migrate()
  }

  #prepare(sql: string): StatementSync {
    let statement = this.#statements.get(sql)
    if (!statement) {
      statement = this.raw.prepare(sql)
      this.#statements.set(sql, statement)
    }
    return statement
  }

  all<T>(sql: string, ...params: Params): T[] {
    return this.#prepare(sql).all(...params) as T[]
  }

  get<T>(sql: string, ...params: Params): T | undefined {
    return this.#prepare(sql).get(...params) as T | undefined
  }

  run(sql: string, ...params: Params): number {
    return Number(this.#prepare(sql).run(...params).changes)
  }

  /** Column names come from our own code, never from a request. */
  insert(table: string, row: Record<string, SQLInputValue>): void {
    const columns = Object.keys(row)
    this.run(
      `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
      ...Object.values(row),
    )
  }

  update(table: string, id: string, changes: Record<string, SQLInputValue>): void {
    const columns = Object.keys(changes)
    if (columns.length === 0) return
    this.run(
      `UPDATE ${table} SET ${columns.map((column) => `${column} = ?`).join(', ')} WHERE id = ?`,
      ...Object.values(changes),
      id,
    )
  }

  tx<T>(work: () => T): T {
    if (this.#depth > 0) return work()
    this.raw.exec('BEGIN IMMEDIATE')
    this.#depth++
    try {
      const result = work()
      this.raw.exec('COMMIT')
      return result
    } catch (error) {
      this.raw.exec('ROLLBACK')
      throw error
    } finally {
      this.#depth--
    }
  }

  close(): void {
    this.#statements.clear()
    this.raw.close()
  }

  #migrate(): void {
    const version = (this.raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version
    if (version > migrations.length) {
      throw new Error(
        `The database was written by a newer version of this app (schema ${version}, this version knows ${migrations.length}). Update the app, or restore an older data folder.`,
      )
    }
    for (let index = version; index < migrations.length; index++) {
      this.tx(() => {
        this.raw.exec(migrations[index]!)
        this.raw.exec(`PRAGMA user_version = ${index + 1}`)
      })
    }
  }
}
