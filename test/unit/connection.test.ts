import assert from 'node:assert/strict'
import { test } from 'node:test'
import { connectionAdvice, parseConnectionString } from '../../shared/connection.ts'

const read = (text: string) => {
  const found = parseConnectionString(text)
  return found && [found.username, found.password, found.host, found.port, found.dbname].join(' | ')
}

test('reads the addresses that hosting dashboards give', () => {
  const plain = 'app | secret | db.example.com | 5433 | shop'
  for (const text of [
    'postgres://app:secret@db.example.com:5433/shop',
    'postgresql://app:secret@db.example.com:5433/shop?sslmode=require&channel_binding=require',
    '  DATABASE_URL="postgres://app:secret@db.example.com:5433/shop"  # production, ask me@example.com',
    'export DATABASE_URL=postgres://app:secret@db.example.com:5433/shop',
    'database_url: postgresql+psycopg2://app:secret@db.example.com:5433/shop',
    "psql 'postgresql://app:secret@db.example.com:5433/shop?sslmode=require'",
    'psql postgres://app:secret@db.example.com:5433/shop -c "SELECT 1"',
    'jdbc:postgresql://db.example.com:5433/shop?user=app&password=secret',
    'postgres://app:secret@db.example.com:5433,other.example.com:5434/shop',
    "host=db.example.com port=5433 dbname=shop user=app password='secret' sslmode=require",
  ]) {
    assert.equal(read(text), plain, text)
  }
})

test('fills in what is left out', () => {
  assert.equal(read('postgres://app@localhost'), 'app |  | localhost | 5432 | app')
  assert.equal(read('postgres://localhost/shop'), ' |  | localhost | 5432 | shop')
  assert.equal(read('postgres://app@[2001:db8::1]:5433/shop'), 'app |  | 2001:db8::1 | 5433 | shop')
  assert.equal(
    read('postgres:///shop?host=/var/run/postgresql&user=app'),
    'app |  | /var/run/postgresql | 5432 | shop',
  )
  assert.equal(read('postgres://app@%2Fvar%2Frun/shop'), 'app |  | /var/run | 5432 | shop')
})

test('reads a password, encoded or not', () => {
  const passwords = [
    'p@ss',
    'a/b',
    'a?b',
    'a#b',
    'a:b',
    '50%off',
    'p@s/s',
    '@/',
    'it\'s "me" p@ss=word\\',
    'ü✓',
  ]
  for (const password of passwords) {
    const expected = `app | ${password} | db.example.com | 5432 | shop`
    assert.equal(
      read(`postgres://app:${encodeURIComponent(password)}@db.example.com/shop?a=b@c`),
      expected,
      password,
    )
    assert.equal(read(`postgres://app:${password}@db.example.com/shop?sslmode=require`), expected, password)
  }
})

test('leaves out what is not a password', () => {
  for (const placeholder of ['[YOUR-PASSWORD]', '<password>', '****************', '']) {
    const found = parseConnectionString(
      `postgresql://postgres:${placeholder}@db.abc.supabase.co:5432/postgres`,
    )
    assert.equal(found?.host, 'db.abc.supabase.co', placeholder)
    assert.equal(found?.password, undefined, placeholder)
  }
})

test('keeps the encryption setting', () => {
  const mode = (name: string) => parseConnectionString(`postgres://a:b@c/d?sslmode=${name}`)?.sslMode
  assert.deepEqual(['require', 'verify-full', 'disable', 'nonsense'].map(mode), [
    'require',
    'verify-full',
    'disable',
    undefined,
  ])
  assert.equal(mode('verify-ca'), 'verify-full', 'never less strict than what was asked for')
  assert.equal(mode('allow'), 'prefer')
})

test('refuses what is not a connection string', () => {
  for (const text of ['', 'hello', 'mysql://a:b@c/d', 'https://example.com', 'postgres://', 'user=app']) {
    assert.equal(parseConnectionString(text), null, text)
  }
})

test('knows the addresses that cannot make backups', () => {
  const neon = connectionAdvice('ep-cool-name-123-pooler.eu-central-1.aws.neon.tech', 5432, false)
  assert.equal(neon?.fix?.host, 'ep-cool-name-123.eu-central-1.aws.neon.tech')
  assert.equal(connectionAdvice('aws-0-eu.pooler.supabase.com', 6543, false)?.fix?.port, 5432)
  assert.equal(connectionAdvice('aws-0-eu.pooler.supabase.com', 5432, false), null)
  assert.equal(connectionAdvice('localhost', 5432, true)?.fix?.host, 'host.docker.internal')
  assert.equal(connectionAdvice('localhost', 5432, false), null)
})
