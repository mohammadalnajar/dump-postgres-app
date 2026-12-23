import assert from 'node:assert/strict'
import { test } from 'node:test'
import { AppError } from '../../server/lib/errors.ts'
import { type ErrorContext, explain } from '../../server/pg/errors.ts'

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
    'tls-required',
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

test('an unknown message is shown as it is, without the noise around it', () => {
  const found = explain(
    new Error('pg_dump: reading schemas\npg_dump: error: something new went wrong'),
    context,
  )
  assert.deepEqual([found.code, found.message], ['unknown', 'something new went wrong'])
  assert.equal(explain(new Error(''), context).message, 'Something went wrong.')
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
