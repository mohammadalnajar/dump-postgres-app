import assert from 'node:assert/strict'
import { test } from 'node:test'
import { AppError } from '../../server/lib/errors.ts'
import { type ErrorContext, explain } from '../../server/pg/errors.ts'
import { PgProcessError } from '../../server/pg/process.ts'

const context: ErrorContext = { host: 'db', port: 5432, username: 'app', inContainer: true }
const fatal = (text: string) =>
  `psql: error: connection to server at "db" (10.0.0.5), port 5432 failed: ${text}`

/** What PostgreSQL really prints, the rule that explains it, and whether trying again can help. */
const MESSAGES: [text: string, code: string, retry: boolean][] = [
  ['spawn /usr/bin/pg_dump ENOENT', 'no-tools', false],
  [
    'psql: error: could not translate host name "db" to address: Name or service not known',
    'host-not-found',
    true,
  ],
  [
    fatal('Connection refused\n\tIs the server running on that host and accepting TCP/IP connections?'),
    'refused',
    true,
  ],
  [fatal('timeout expired'), 'timeout', true],
  [
    fatal('FATAL:  no pg_hba.conf entry for host "10.0.0.9", user "app", database "shop", no encryption'),
    'not-allowed',
    false,
  ],
  [
    fatal('FATAL:  no pg_hba.conf entry for host "10.0.0.9", user "app", database "shop", SSL encryption'),
    'not-allowed',
    false,
  ],
  [fatal('FATAL:  password authentication failed for user "app"'), 'wrong-password', false],
  [fatal('fe_sendauth: no password supplied'), 'password-missing', false],
  [fatal('FATAL:  Tenant or user not found'), 'pooler', false],
  [fatal('FATAL:  database "shop" does not exist'), 'database-missing', false],
  [fatal('FATAL:  sorry, too many clients already'), 'busy', true],
  [fatal('FATAL:  the database system is starting up'), 'starting', true],
  [fatal('server does not support SSL, but SSL was required'), 'tls-unavailable', false],
  [fatal('SSL error: certificate verify failed'), 'tls-untrusted', false],
  ['pg_dump: error: query failed: ERROR:  permission denied for table customers', 'permission', false],
  [
    'pg_dump: error: query failed: ERROR:  query would be affected by row-level security policy for table "notes"',
    'row-security',
    false,
  ],
  [
    'pg_dump: error: aborting because of server version mismatch\npg_dump: detail: server version: 19.0; pg_dump version: 16.16',
    'server-too-new',
    false,
  ],
  ['pg_dump: error: query failed: ERROR:  canceling statement due to lock timeout', 'locked', true],
  ['pg_dump: error: no matching schemas were found', 'nothing-selected', false],
  ['pg_dump: error: no matching schemas were found for pattern ""audit""', 'nothing-selected', false],
  ['ENOSPC: no space left on device, write', 'disk-full', true],
  ['pg_dump: error: could not write to output file: No space left on device', 'disk-full', true],
  [
    'pg_dump: error: Dumping the contents of table "x" failed: PQgetCopyData() failed.\npg_dump: detail: Error message from server: server closed the connection unexpectedly',
    'connection-lost',
    true,
  ],
  ['ERROR:  permission denied to create database', 'create-denied', false],
  ['ERROR:  database "shop_2" already exists', 'database-exists', false],
  ['ERROR:  extension "postgis" is not available', 'extension-missing', false],
  ['ERROR:  must be able to SET ROLE "owner"', 'ownership', false],
  ['pg_restore: error: unsupported version (1.17) in file header', 'archive-too-new', false],
]

test('every known message is explained, and only the ones that can pass are tried again', () => {
  for (const [text, code, retry] of MESSAGES) {
    const found = explain(new Error(text), context)
    assert.equal(found.code, code, text)
    assert.equal(found.retry, retry, text)
    assert.ok(found.hint, `${code} has no advice`)
    assert.doesNotMatch(`${found.message} ${found.hint}`, /undefined|null|\$\{/, code)
  }
})

test('localhost inside a container gets its own advice', () => {
  const refused = new Error(
    'connection to server at "localhost" (127.0.0.1), port 5432 failed: Connection refused',
  )
  assert.match(explain(refused, { ...context, host: 'localhost' }).hint!, /host\.docker\.internal/)
  assert.doesNotMatch(explain(refused, { ...context, inContainer: false }).hint!, /docker/)
})

test('PostgreSQL on the machine itself refuses Docker twice, and each time the advice is exact', () => {
  const here = { ...context, host: 'host.docker.internal', port: 5488 }
  const from = 'connection to server at "host.docker.internal" (172.17.0.1), port 5488 failed:'
  const refused = `psql: error: ${from} Connection refused\n\tIs the server running on that host and accepting TCP/IP connections?`
  assert.match(
    explain(new Error(refused), here).hint!,
    /listen_addresses = 'localhost,172\.17\.0\.1' in postgresql\.conf/,
  )
  // It tries with and without encryption, so it names both.
  const entry = 'FATAL:  no pg_hba.conf entry for host "172.20.0.2", user "backup", database "shop"'
  const unknown = `psql: error: ${from} ${entry}, SSL encryption\n${from} ${entry}, no encryption`
  const found = explain(new Error(unknown), here)
  assert.equal(found.message, 'The server does not let “backup” connect to “shop” from 172.20.0.2.')
  assert.match(found.hint!, /pg_hba\.conf .*: host all backup 172\.16\.0\.0\/12 scram-sha-256$/)
})

test('the line for pg_hba.conf fits the address, the user and the kind of connection', () => {
  const advice = (address: string, user: string, more: Partial<ErrorContext> = {}) =>
    explain(
      new Error(
        fatal(
          `FATAL:  no pg_hba.conf entry for host "${address}", user "${user}", database "shop", no encryption`,
        ),
      ),
      { ...context, ...more },
    ).hint!
  assert.match(advice('10.0.0.9', 'app'), /host all app 10\.0\.0\.9\/32 scram-sha-256/)
  assert.match(advice('2001:db8::9', 'my app'), /host all "my app" 2001:db8::9\/128 scram-sha-256/)
  assert.match(advice('172.20.0.2', 'app', { inContainer: false }), /172\.20\.0\.2\/32/)
  assert.match(advice('10.0.0.9', 'app', { sslMode: 'disable' }), /may only accept encrypted connections/)
  assert.doesNotMatch(advice('10.0.0.9', 'app', { sslMode: 'prefer' }), /encrypted/)
})

test('an unknown message is shown as it is, without the noise around it', () => {
  const found = explain(
    new Error('pg_dump: reading schemas\npg_dump: error: something new went wrong'),
    context,
  )
  assert.deepEqual([found.code, found.message], ['unknown', 'something new went wrong'])
  assert.equal(explain(new Error(''), context).message, 'Something went wrong.')
})

test('an unknown error in another language is shown without the noise as well', () => {
  const found = explain(
    new PgProcessError(
      'psql',
      3,
      'psql:<stdin>:7: FEHLER:  42704: Typ »farbe« existiert nicht\nLINE 1: CREATE TABLE a (b farbe);\n                          ^\nLOCATION:  typenameType, parse_type.c:270\n',
    ),
    context,
  )
  assert.deepEqual([found.code, found.message], ['unknown', 'Typ »farbe« existiert nicht'])
})

test('a schema that is gone is called by its name', () => {
  const message = (pattern: string) =>
    explain(new Error(`pg_dump: error: no matching schemas were found${pattern}`), context).message
  assert.equal(message(' for pattern ""audit""'), 'There is no schema “audit” in this database.')
  assert.equal(message(' for pattern ""we""ird""'), 'There is no schema “we"ird” in this database.')
  assert.equal(message(''), 'None of the chosen schemas exists in this database.')
})

test('our own errors keep their words', () => {
  const found = explain(
    new AppError(422, 'damaged', 'The file is damaged.', { hint: 'Make a new one.' }),
    context,
  )
  assert.deepEqual(found, {
    code: 'damaged',
    message: 'The file is damaged.',
    hint: 'Make a new one.',
    retry: false,
  })
})
