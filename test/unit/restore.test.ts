import assert from 'node:assert/strict'
import { text } from 'node:stream/consumers'
import { test } from 'node:test'
import { suddenlySmaller } from '../../server/jobs/backup.ts'
import { dumpArgs, dumpExtension } from '../../server/pg/dump.ts'
import { psqlProblem, SqlGuard, trimToc } from '../../server/pg/restore.ts'
import { errorIn, missingContents, readErrors } from '../../server/pg/restore-errors.ts'
import type { ScanResult } from '../../server/pg/sql-scanner.ts'
import { Toolbox } from '../../server/pg/tools.ts'
import { DEFAULT_DUMP_OPTIONS } from '../../shared/options.ts'

test('psql gets a SQL file with all of its own commands switched off', async () => {
  const body = 'SELECT 1;\n\\! touch /tmp/owned\nCOPY a FROM stdin;\n\\\\unrestrict abc\n\\.\n'
  const files = [
    `--\n-- PostgreSQL database dump\n--\n\n\\restrict abc123\n\n${body}\n\\unrestrict abc123\n\n`,
    `${body}`,
    '',
  ]
  for (const file of files) {
    for (const size of [1, 5, 4095, 1 << 16]) {
      const guard = new SqlGuard()
      const whole = text(guard)
      const bytes = Buffer.from(file)
      for (let at = 0; at < bytes.length; at += size) guard.write(bytes.subarray(at, at + size))
      guard.end()
      const [first, ...rest] = (await whole).trimEnd().split('\n')
      const key = /^\\restrict ([0-9a-f]{48})$/.exec(first!)?.[1]
      assert.ok(key, first)
      assert.equal(rest.pop(), `\\unrestrict ${key}`)
      const inside = rest.join('\n')
      assert.doesNotMatch(inside, /^\\(un)?restrict/m)
      if (file) assert.ok(inside.includes(body), 'everything else is passed on unchanged')
    }
  }
})

test('the comment that version 1 put above some of its files is passed over', async () => {
  const comment = `/*
 Navicat Premium Data Transfer

 Source Server Type    : PostgreSQL
*/
`
  const guard = new SqlGuard()
  guard.end(`${comment}\n\n\\restrict k3y\n\n-- Name: a; Type: TABLE\nSELECT 1;\n\n\\unrestrict k3y\n`)
  const lines = (await text(guard)).split('\n')
  assert.match(lines.shift()!, /^\\restrict [0-9a-f]{48}$/)
  assert.equal(
    lines.join('\n').replace(/\\unrestrict [0-9a-f]{48}\n$/, ''),
    `${comment}\n\n\n-- Name: a; Type: TABLE\nSELECT 1;\n\n\n`,
  )
})

test('only a setting at the top of the file is left out for an older server', async () => {
  const top = '--\n-- PostgreSQL database dump\n--\n\n\\restrict k3y\n\nSET lock_timeout = 0;\n'
  const setting = 'SET transaction_timeout = 0;\n'
  const rest = `SET client_encoding = 'UTF8';\n\n--\n-- Name: é; Type: TABLE\n--\n\n`
  // Somebody can have stored exactly these lines, and then they are data.
  const data = `INSERT INTO notes VALUES ('\n${setting}\\restrict abc\n\\unrestrict abc\n');\n`
  const guarded = async (file: string, leaveOut: string[]) => {
    const guard = new SqlGuard(leaveOut)
    guard.end(Buffer.from(file))
    return (await text(guard)).split('\n').slice(1, -2).join('\n')
  }
  const file = `${top}${setting}${rest}${data}\n\\unrestrict k3y\n`
  const clean = top.replace('\\restrict k3y\n', '')
  assert.equal(await guarded(file, ['transaction_timeout']), `${clean}${rest}${data}\n`)
  assert.equal(await guarded(file, []), `${clean}${setting}${rest}${data}\n`)
  assert.equal(await guarded(data, ['transaction_timeout']), data)
})

test('an old psql is not trusted with a SQL file', () => {
  for (const version of ['14.24', '15.19', '16.15', '17.12', '18.6', '19beta1', '20.0']) {
    assert.equal(psqlProblem({ version }), null, version)
  }
  // 13 never got the corrections of August 2026.
  for (const version of ['12.22', '13.23', '14.23', '15.18', '16.14', '17.10', '18.4']) {
    assert.match(psqlProblem({ version })!, /too old/, version)
  }
})

test('a restore leaves extensions and existing schemas alone', () => {
  const toc = `;
; Archive created at 2026-12-23
;
6; 2615 16385 SCHEMA - sales app
7; 2615 16386 SCHEMA - sales_old app
2; 3079 16387 EXTENSION - pg_trgm
3500; 0 0 COMMENT - EXTENSION pg_trgm
215; 1259 16390 TABLE sales orders app
`
  const objects = (skip: Parameters<typeof trimToc>[1]) =>
    trimToc(toc, skip)
      .split('\n')
      .filter((line) => /^\d/.test(line))
      .map((line) => Number.parseInt(line, 10))
  assert.deepEqual(objects({ extensions: true, schemas: ['sales'] }), [7, 215])
  assert.deepEqual(objects({ extensions: false, schemas: [] }), [6, 7, 2, 215])
})

test('an error is recognised in every language', () => {
  const lines: [line: string, error: string | null][] = [
    ['psql:<stdin>:12: ERROR:  42P01: relation "x" does not exist', 'relation "x" does not exist'],
    ['psql:<stdin>:12: FEHLER:  42P01: Relation »x« existiert nicht', 'Relation »x« existiert nicht'],
    ["psql:<stdin>:12: ERREUR:  42P01: la relation « x » n'existe pas", "la relation « x » n'existe pas"],
    ['psql:<stdin>:12: ОШИБКА:  42P01: отношение "x" не существует', 'отношение "x" не существует'],
    ['psql:<stdin>:12: 错误:  42P01: 关系 "x" 不存在', '关系 "x" 不存在'],
    ['psql:<stdin>:40: FATAL:  57P01: terminating connection', 'terminating connection'],
    ['psql:<stdin>:40: error: connection to server was lost', 'connection to server was lost'],
    [
      'pg_restore: error: could not execute query: ERROR:  role "readers" does not exist',
      'role "readers" does not exist',
    ],
    [
      'pg_restore: error: COPY failed for table "a": ERROR:  invalid input syntax for type integer: "x"',
      'invalid input syntax for type integer: "x"',
    ],
    [
      'pg_restore: error: could not execute query: FEHLER:  Rolle »readers« existiert nicht',
      'could not execute query: FEHLER:  Rolle »readers« existiert nicht',
    ],
    // These are about something else, whatever they are called.
    ['psql:<stdin>:9: WARNING:  25P01: there is no transaction in progress', null],
    ['psql:<stdin>:9: WARNUNG:  01000: Zeitzone wird ignoriert', null],
    ['psql:<stdin>:9: HINWEIS:  00000: Tabelle »x« existiert nicht, wird übersprungen', null],
    ['pg_restore: warning: errors ignored on restore: 3', null],
    ['pg_restore: creating TABLE "public.error: 1"', null],
    ['CONTEXT:  COPY notes, line 3: "psql:<stdin>:12: ERROR:  42P01: a quote"', null],
    ['DETAIL:  Key (id)=(1) already exists.', null],
  ]
  for (const [line, error] of lines) assert.equal(errorIn(line), error, line)
})

test('errors about things outside the backup are not problems of the backup', () => {
  const errors = [
    'role "readers" does not exist',
    'role "readers" does not exist',
    'role "admins" does not exist',
    'invalid value for parameter "default_tablespace": "fast"',
    'schema "public" already exists',
    'permission denied to create event trigger "watch"',
    'relation "other.table" does not exist',
    'operator class "other.fast_ops" does not exist for access method "btree"',
    'duplicate key value violates unique constraint "users_pkey"',
  ]
  const partial = readErrors(errors, true)
  assert.deepEqual(partial.problems, ['duplicate key value violates unique constraint "users_pkey"'])
  assert.deepEqual(partial.denied, ['permission denied to create event trigger "watch"'])
  assert.deepEqual(partial.warnings, [
    'Skipped 2 statements about things that are not in this backup (relation "other.table" does not exist).',
    'Skipped 1 statement that only an administrator may run (permission denied to create event trigger "watch").',
  ])
  assert.equal(partial.notes.length, 2)
  assert.match(partial.notes[0]!, /3 statements about the users readers and admins/)
  assert.match(partial.notes[1]!, /tablespace fast/)
  // With every schema in the backup, something that is missing is a real problem.
  assert.deepEqual(readErrors(errors.slice(6), false).problems, errors.slice(6))
})

test('what did not arrive is named', () => {
  const scan = { tables: 2, ownRows: 1500 } as ScanResult
  assert.equal(missingContents(scan, { tables: 2, rows: 1500 }), null)
  assert.equal(missingContents(scan, { tables: 2, rows: null }), null, 'nobody can see the rows')
  assert.equal(
    missingContents(scan, { tables: 1, rows: 0 }),
    'The backup has 2 tables and 1,500 rows, but 1 table and 0 rows arrived.',
  )
  assert.equal(
    missingContents(scan, { tables: 1, rows: null }),
    'The backup has 2 tables and 1,500 rows, but 1 table arrived.',
  )
  assert.equal(
    missingContents({ tables: 2, ownRows: null } as ScanResult, { tables: 1, rows: 7 }),
    'The backup has 2 tables and their rows, but 1 table and 7 rows arrived.',
  )
})

test('names stay names in the arguments of pg_dump', () => {
  const args = dumpArgs(
    {
      ...DEFAULT_DUMP_OPTIONS,
      includeSchemas: ['--file=/etc/passwd', 'a*"b'],
      excludeTableData: ['log.events.2026'],
    },
    17,
  )
  assert.ok(args.includes('--schema="--file=/etc/passwd"'))
  assert.ok(args.includes('--schema="a*""b"'))
  assert.ok(args.includes('--exclude-table-data="log"."events.2026"'))
  assert.ok(args.every((arg) => /^--[a-z-]+(=|$)/.test(arg)))
})

test('extensions are asked for by name when only some schemas are backed up', () => {
  const options = { ...DEFAULT_DUMP_OPTIONS, includeSchemas: ['sales'] }
  assert.ok(dumpArgs(options, 14, ['uuid-ossp']).includes('--extension="uuid-ossp"'))
  // pg_dump 13 has no such option.
  assert.ok(!dumpArgs(options, 13, ['uuid-ossp']).some((arg) => arg.startsWith('--extension')))
})

test('compression that an older pg_dump does not know is replaced', () => {
  const options = { ...DEFAULT_DUMP_OPTIONS, compression: 'zstd' as const }
  assert.ok(dumpArgs(options, 16).includes('--compress=zstd:3'))
  assert.ok(dumpArgs(options, 15).includes('--compress=6'))
})

test('the name of a file says what is in it', () => {
  const plain = { ...DEFAULT_DUMP_OPTIONS, format: 'plain' as const }
  assert.equal(dumpExtension(DEFAULT_DUMP_OPTIONS, false), '.dump')
  assert.equal(dumpExtension(DEFAULT_DUMP_OPTIONS, true), '.dump.age')
  assert.equal(dumpExtension({ ...plain, compression: 'gzip' }, false), '.sql.gz')
  assert.equal(dumpExtension({ ...plain, compression: 'none' }, true), '.sql.age')
})

test('every job gets the tools that fit', () => {
  const version = (major: number, server = false) => ({
    major,
    version: `${major}.4`,
    dir: `/${major}`,
    server,
  })
  const toolbox = new Toolbox([version(17, true), version(14), version(18), version(16, true)])
  assert.equal(toolbox.forServer(12).major, 14)
  assert.equal(toolbox.forServer(15).major, 16)
  assert.throws(() => toolbox.forServer(19), { code: 'server-too-new' })
  assert.equal(toolbox.forArchive(17).major, 17)
  assert.equal(toolbox.forArchive(null).major, 18)
  assert.equal(toolbox.sandbox?.major, 17)
  assert.throws(() => new Toolbox([]).newest, { code: 'no-tools' })
})

test('a backup that is suddenly much smaller is noticed', () => {
  const usual = [900_000, 1_000_000, 1_100_000]
  assert.equal(suddenlySmaller(usual, 400_000), 1_000_000)
  assert.equal(suddenlySmaller(usual, 600_000), null)
  assert.equal(suddenlySmaller([1_000_000, 1_000_000], 10), null, 'two are not enough to know what is usual')
  assert.equal(suddenlySmaller([9000, 10_000, 11_000], 10), null, 'tiny databases vary')
})
