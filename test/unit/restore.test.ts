import assert from 'node:assert/strict'
import { text } from 'node:stream/consumers'
import { test } from 'node:test'
import { suddenlySmaller } from '../../server/jobs/backup.ts'
import { dumpArgs, dumpExtension } from '../../server/pg/dump.ts'
import { psqlProblem, SqlGuard, trimToc } from '../../server/pg/restore.ts'
import { readErrors } from '../../server/pg/restore-errors.ts'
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
  for (const version of ['14.19', '15.14', '16.16', '17.6', '18.0', '19beta1']) {
    assert.equal(psqlProblem({ version }), null, version)
  }
  for (const version of ['12.22', '14.18', '16.9', '17.5']) {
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

test('errors about things outside the backup are not problems of the backup', () => {
  const found = readErrors(
    [
      'pg_restore: error: could not execute query: ERROR:  role "readers" does not exist',
      'psql:<stdin>:12: ERROR:  role "readers" does not exist',
      'psql:<stdin>:13: ERROR:  role "admins" does not exist',
      'ERROR:  invalid value for parameter "default_tablespace": "fast"',
      'ERROR:  schema "public" already exists',
      'ERROR:  permission denied to create event trigger "watch"',
      'ERROR:  relation "other.table" does not exist',
      'ERROR:  duplicate key value violates unique constraint "users_pkey"',
      'pg_restore: warning: errors ignored on restore: 3',
    ],
    true,
  )
  assert.deepEqual(found.problems, ['duplicate key value violates unique constraint "users_pkey"'])
  assert.equal(found.denied.length, 1)
  assert.equal(found.notes.length, 3)
  assert.match(found.notes.join('\n'), /3 statements about the users readers and admins/)
  // With every schema in the backup, a missing table is a real problem.
  assert.deepEqual(readErrors(['ERROR:  relation "x" does not exist'], false).problems, [
    'relation "x" does not exist',
  ])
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
