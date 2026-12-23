const NEWLINE = 10
const HEAD = 2048
const TAIL = 64

export interface ScanResult {
  /** The file ends the way pg_dump ends it, so nothing was cut off. */
  complete: boolean
  tables: number
  /** Exact number of rows in COPY blocks; null when the file uses INSERT statements. */
  rows: number | null
  extensions: { name: string; schema: string | null }[]
  /** Made by the "Navicat" mode of version 1, whose output is known to be broken. */
  navicat: boolean
}

/**
 * Reads the SQL text of a dump as it streams by and counts what is in it.
 *
 * Only the start and the end of each line are kept, so a row of any size is
 * fine. Rows inside a COPY block are counted but never looked at: a customer
 * may well have typed "CREATE TABLE" into a text field.
 */
export class SqlScanner {
  #head = ''
  #tail = ''
  #inCopy = false
  #sawInsert = false
  #copyRows = 0
  #firstLines = ''
  #ending = false
  readonly #result: ScanResult = { complete: false, tables: 0, rows: null, extensions: [], navicat: false }

  push(chunk: Buffer): void {
    let start = 0
    while (start < chunk.length) {
      const end = chunk.indexOf(NEWLINE, start)
      if (end === -1) {
        this.#extend(chunk, start, chunk.length)
        return
      }
      this.#extend(chunk, start, end)
      this.#line()
      start = end + 1
    }
  }

  finish(): ScanResult {
    if (this.#head) this.#line()
    this.#result.complete = this.#ending
    this.#result.rows = this.#sawInsert ? null : this.#copyRows
    this.#result.navicat = this.#firstLines.includes('Navicat Premium Data Transfer')
    return this.#result
  }

  #extend(chunk: Buffer, start: number, end: number): void {
    if (this.#head.length < HEAD) {
      this.#head += chunk.toString('latin1', start, Math.min(end, start + HEAD - this.#head.length))
    }
    if (!this.#inCopy) {
      this.#tail = (this.#tail + chunk.toString('latin1', Math.max(start, end - TAIL), end)).slice(-TAIL)
    }
  }

  #line(): void {
    const line = this.#head
    const tail = this.#tail
    this.#head = ''
    this.#tail = ''
    if (this.#inCopy) {
      if (line === '\\.') this.#inCopy = false
      else this.#copyRows++
      return
    }
    if (this.#firstLines.length < 4000) this.#firstLines += `${line}\n`
    if (line.startsWith('COPY ') && tail.trimEnd().endsWith('FROM stdin;')) this.#inCopy = true
    else if (line.startsWith('INSERT INTO ')) this.#sawInsert = true
    else if (/^CREATE (UNLOGGED )?TABLE /.test(line)) this.#result.tables++
    else if (line.startsWith('CREATE EXTENSION ')) this.#extension(line)
    else if (line.startsWith('-- PostgreSQL database dump complete')) this.#ending = true
  }

  #extension(line: string): void {
    const found =
      /^CREATE EXTENSION (?:IF NOT EXISTS )?("(?:[^"]|"")+"|[\w$]+)(?: WITH SCHEMA ("(?:[^"]|"")+"|[\w$]+))?/.exec(
        line,
      )
    if (!found) return
    const name = unquote(found[1]!)
    if (name !== 'plpgsql')
      this.#result.extensions.push({ name, schema: found[2] ? unquote(found[2]) : null })
  }
}

const unquote = (name: string) =>
  name.startsWith('"')
    ? Buffer.from(name.slice(1, -1).replaceAll('""', '"'), 'latin1').toString('utf8')
    : name
