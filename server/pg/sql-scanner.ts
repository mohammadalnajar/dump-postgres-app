const NEWLINE = 10
const HEAD = 2048
const TAIL = 64

/** The comment that pg_dump writes above every object: "-- Name: orders; Type: TABLE; Schema: sales; Owner: app" */
const HEADER = /^-- (?:\w+ for )?Name: (.*); Type: ([A-Z ]+); Schema: (.*); Owner: /

export interface ScanResult {
  /** The file ends the way pg_dump ends it, so nothing was cut off. */
  complete: boolean
  tables: number
  /** Exact number of rows in COPY blocks; null when the file uses INSERT statements. */
  rows: number | null
  /** The same without tables that an extension brings along, which can hold rows of their own. */
  ownRows: number | null
  extensions: { name: string; schema: string | null }[]
  /** Made by the "Navicat" mode of version 1, whose output is known to be broken. */
  navicat: boolean
}

/**
 * Reads the SQL text of a dump as it streams by and counts what is in it.
 *
 * Only the start and the end of each line are kept, so a row of any size is
 * fine. A line only counts below the header it belongs to. Rows, functions and
 * comments can hold any text, "CREATE TABLE" and "COPY" included.
 */
export class SqlScanner {
  #head = ''
  #tail = ''
  #inCopy = false
  #sawInsert = false
  #rows = 0
  #ownRows = 0
  #firstLines = ''
  #section = ''
  #table = ''
  readonly #ownTables = new Set<string>()
  readonly #result: ScanResult = {
    complete: false,
    tables: 0,
    rows: null,
    ownRows: null,
    extensions: [],
    navicat: false,
  }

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
    if (!this.#sawInsert) Object.assign(this.#result, { rows: this.#rows, ownRows: this.#ownRows })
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
      if (line === '\\.' || line === '\\.\r') this.#inCopy = false
      else {
        this.#rows++
        if (this.#ownTables.has(this.#table)) this.#ownRows++
      }
      return
    }
    if (this.#firstLines.length < 4000) this.#firstLines += `${line}\n`
    if (line.startsWith('--')) this.#comment(line)
    else if (line.trim() && !line.startsWith('\\unrestrict ')) this.#statement(line, tail)
  }

  #comment(line: string): void {
    const [, name, type, schema] = HEADER.exec(line) ?? []
    if (type) {
      this.#section = type
      this.#table = `${schema}.${name}`
      if (type === 'TABLE') {
        this.#result.tables++
        this.#ownTables.add(this.#table)
      }
    } else if (line.startsWith('-- PostgreSQL database dump complete')) {
      this.#result.complete = true
    }
  }

  #statement(line: string, tail: string): void {
    // Whatever looked like the end was not the end.
    this.#result.complete = false
    if (this.#section === 'EXTENSION') this.#extension(line)
    if (this.#section !== 'TABLE DATA') return
    if (line.startsWith('INSERT INTO ')) this.#sawInsert = true
    else if (line.startsWith('COPY ') && tail.trimEnd().endsWith('FROM stdin;')) this.#inCopy = true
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
