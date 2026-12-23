import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { loadConfig } from '../../server/config.ts'

const load = (env: Record<string, string> = {}) => loadConfig(env, '/app')

test('works without any settings, and is then only reachable from this machine', () => {
  const config = load()
  assert.deepEqual(
    [config.host, config.port, config.basePath, config.trustProxy, config.dataDir, config.backupDir],
    ['127.0.0.1', 8080, '', 0, '/app/data', '/app/backups'],
  )
  assert.equal(config.firstUser, undefined)
})

test('understands the settings of version 1', () => {
  const config = load({
    APP_PORT: '3000',
    APP_BASE_PATH: 'tools/backup/',
    APP_TITLE: ' My backups ',
    AUTH_USERNAME: 'mo',
    AUTH_PASSWORD: 'correct horse battery',
    TRUST_PROXY: 'true',
    TZ: 'Europe/Amsterdam',
    CRON_ENCRYPTION_KEY: 'a'.repeat(64),
  })
  assert.deepEqual(
    [config.port, config.basePath, config.title, config.trustProxy, config.timezone],
    [3000, '/tools/backup', 'My backups', 1, 'Europe/Amsterdam'],
  )
  assert.deepEqual(config.firstUser, { username: 'mo', password: 'correct horse battery' })
  assert.equal(config.legacyKey, 'a'.repeat(64))
})

test('a weak or hashed password from the environment is not used', () => {
  const problems: [Record<string, string>, RegExp][] = [
    [{ AUTH_USERNAME: 'admin', AUTH_PASSWORD: 'admin123' }, /too weak/],
    [{ AUTH_USERNAME: 'admin', AUTH_PASSWORD: `$2b$12$${'x'.repeat(53)}` }, /bcrypt/],
    [{ AUTH_USERNAME: 'admin' }, /both/],
  ]
  for (const [env, problem] of problems) {
    const config = load(env)
    assert.equal(config.firstUser, undefined)
    assert.match(config.firstUserProblem!, problem)
  }
})

test('mistakes stop the start with a clear message', () => {
  const mistakes: [Record<string, string>, RegExp][] = [
    [{ PORT: 'http' }, /PORT must be a number from 0 to 65535, but it is "http"/],
    [{ PORT: '70000' }, /PORT must be/],
    [{ MAX_CONCURRENT_RUNS: '0' }, /MAX_CONCURRENT_RUNS must be/],
    [{ TRUST_PROXY: 'loopback' }, /TRUST_PROXY must be/],
    [{ APP_BASE_PATH: '/a b' }, /APP_BASE_PATH/],
    [{ LOG_LEVEL: 'loud' }, /LOG_LEVEL must be one of/],
    [{ APP_ENCRYPTION_KEY_FILE: '/run/secrets/missing' }, /does not exist/],
  ]
  for (const [env, message] of mistakes) assert.throws(() => load(env), message)
})

test('empty values count as not set', () => {
  const config = load({ PORT: '', APP_TITLE: ' ', TRUST_PROXY: '', APP_BASE_PATH: '/', TZ: 'Mars/Olympus' })
  assert.deepEqual(
    [config.port, config.title, config.trustProxy, config.basePath],
    [8080, 'Postgres Backup', 0, ''],
  )
  assert.notEqual(config.timezone, 'Mars/Olympus')
})

test('the key can come from a file, as Docker secrets do', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pgb-unit-'))
  t.after(() => rmSync(dir, { recursive: true }))
  writeFileSync(join(dir, 'key'), 'the key\n')
  assert.equal(load({ APP_ENCRYPTION_KEY_FILE: join(dir, 'key') }).encryptionKey, 'the key')
})
