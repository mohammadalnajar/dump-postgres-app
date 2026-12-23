import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { findNewFiles } from '../../server/data/find-files.ts'
import { currentStep, totpCode } from '../../server/lib/totp.ts'
import { Toolbox } from '../../server/pg/tools.ts'
import { type Client, startTestApp, type TestApp, USER } from '../helpers/app.ts'

const noTools = new Toolbox([])
let app: TestApp
let client: Client

before(async () => {
  app = await startTestApp({ toolbox: noTools, env: { TRUST_PROXY: '1' } })
})
after(() => app?.stop())

test('the first account needs the setup code from the log', async () => {
  const visitor = app.visitor()
  assert.equal((await visitor.get('/api/session')).body.state, 'setup')
  const guess = await visitor.post('/api/setup', { code: 'aaaa-bbbb-cccc', ...USER })
  assert.equal(guess.status, 403)
  const weak = await visitor.post('/api/setup', {
    code: app.setupCode.value,
    username: 'mo',
    password: 'admin123',
  })
  assert.equal(weak.status, 422)
  assert.ok(weak.body.error.fields.password)
  const code = app.setupCode.value
  client = await app.signedIn()
  assert.equal((await client.get('/api/session')).body.state, 'signed-in')
  // The code works once.
  assert.equal((await visitor.post('/api/setup', { code, ...USER })).status, 409)
})

test('nothing but the sign-in works without a session', async () => {
  const visitor = app.visitor()
  const paths = [
    'overview',
    'databases',
    'databases/x',
    'databases/x/inspect',
    'schedules',
    'backups',
    'backups/x',
    'backups/x/download',
    'runs',
    'runs/x',
    'settings',
    'system',
    'audit',
    'events',
    'account/sessions',
    'nothing',
  ]
  for (const path of paths) assert.equal((await visitor.get(`/api/${path}`)).status, 401, path)
  for (const path of [
    'databases',
    'databases/test',
    'settings/encryption/key',
    'confirm-password',
    'account/totp',
  ]) {
    assert.equal((await visitor.post(`/api/${path}`)).status, 401, path)
  }
  assert.equal((await visitor.get('/health')).status, 200)
  // Not even a stolen database file contains a usable session token.
  const token = [...client.cookies.values()][0]!
  assert.equal(
    app.services.db.all('SELECT * FROM sessions').some((row) => JSON.stringify(row).includes(token)),
    false,
  )
})

test('the session cookie cannot be read by scripts or sent by other sites', async () => {
  const visitor = app.visitor()
  const plain = await visitor.post('/api/login', USER)
  assert.match(
    plain.headers.get('set-cookie')!,
    /^postgres-backup=[\w-]{43}; Max-Age=\d+; Path=\/; HttpOnly; SameSite=Strict$/,
  )
  const host = new URL(app.url).host
  const secure = await visitor.post('/api/login', USER, { Origin: `https://${host}`, Host: host })
  assert.match(secure.headers.get('set-cookie')!, /^__Host-postgres-backup=.*; Secure/)
})

test('requests from other websites are refused', async () => {
  const send = (headers: Record<string, string>) => client.post('/api/databases/test', {}, headers)
  assert.equal((await send({ Origin: 'https://evil.example' })).status, 403)
  assert.equal((await send({ 'Sec-Fetch-Site': 'cross-site' })).status, 403)
  assert.equal((await send({ 'Sec-Fetch-Site': 'same-site' })).status, 403)
  assert.equal((await send({ Origin: 'null' })).status, 403)
  assert.equal((await send({ 'Content-Type': 'text/plain' })).status, 415)
  assert.equal((await send({ 'Content-Type': 'application/x-www-form-urlencoded' })).status, 415)
  assert.equal((await send({})).status, 422)
})

test('every answer carries the security headers', async () => {
  for (const path of ['/', '/api/session', '/api/nothing', '/health', '/assets/nothing.js']) {
    const { headers } = await app.visitor().get(path)
    const policy = headers.get('content-security-policy') ?? ''
    assert.match(policy, /default-src 'none'/, path)
    assert.match(policy, /frame-ancestors 'none'/, path)
    assert.doesNotMatch(policy, /unsafe|\*/, path)
    assert.equal(headers.get('x-content-type-options'), 'nosniff', path)
  }
  assert.equal((await client.get('/api/session')).headers.get('cache-control'), 'no-store')
})

test('paths cannot leave the folder of the web pages', async () => {
  for (const path of [
    '/../package.json',
    '/%2e%2e/package.json',
    '/assets/..%2f..%2f..%2fpackage.json',
    '/..%5cserver/main.ts',
  ]) {
    const answer = await rawGet(path)
    assert.ok(
      [400, 404].includes(answer.status) || answer.body.includes('<!doctype html>'),
      `${path}: ${answer.status}`,
    )
    assert.ok(!answer.body.includes('"dependencies"'), path)
  }
})

test('large and broken requests are refused', async () => {
  assert.equal((await client.post('/api/databases', { name: 'x'.repeat(500_000) })).status, 413)
  const broken = await fetch(`${app.url}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{"username":',
  })
  assert.equal(broken.status, 400)
})

describe('guessing passwords', () => {
  const login = (ip: string, password = 'wrong', username = USER.username) =>
    app.visitor().post('/api/login', { username, password }, { 'X-Forwarded-For': ip })

  test('is stopped after five attempts from one address, also when they are sent at once', async () => {
    const answers = await Promise.all(Array.from({ length: 30 }, () => login('203.0.113.7')))
    const checked = answers.filter((answer) => answer.status === 401).length
    assert.equal(checked, 5)
    assert.equal(answers.filter((answer) => answer.status === 429).length, 25)
    // Even the right password has to wait now.
    assert.equal((await login('203.0.113.7', USER.password)).status, 429)
    // Other people are not affected.
    assert.equal((await login('198.51.100.1', USER.password)).status, 200)
  })

  test('cannot be continued with a made-up address', async () => {
    for (let index = 0; index < 5; index++) await login(`10.0.0.${index}, 203.0.113.8`)
    // The proxy adds the real address at the end. What the visitor wrote before it does not count.
    assert.equal((await login('10.9.9.9, 203.0.113.8')).status, 429)
  })

  test('counts a whole IPv6 network as one address', async () => {
    for (let index = 0; index < 5; index++) await login(`2001:db8:1:2::${index}`)
    assert.equal((await login('2001:db8:1:2:aaaa::9')).status, 429)
    assert.equal((await login('2001:db8:1:3::9')).status, 401)
  })

  test('gives the same answer for a user that does not exist', async () => {
    const known = await login('203.0.113.20')
    const unknown = await login('203.0.113.21', 'wrong', 'nobody')
    assert.deepEqual(known.body, unknown.body)
    assert.equal(known.status, unknown.status)
  })
})

test('sensitive actions need the password again', async () => {
  const id = [...client.cookies.values()][0]!
  const put = (at: number) => app.services.db.run('UPDATE sessions SET confirmed_at = ?', at)
  assert.ok(id)
  await client.put('/api/settings/encryption', { enabled: true })
  put(Date.now() - 11 * 60_000)
  const refused = await client.post('/api/settings/encryption/key')
  assert.equal(refused.status, 403)
  assert.equal(refused.body.error.code, 'confirm-password')
  // A restore into a new database changes nothing that exists. The other two do.
  writeFileSync(join(app.services.backups.dir, 'old.sql'), 'SELECT 1;')
  const [old] = findNewFiles(app.services.backups, [])
  const restore = async (input: object) =>
    (await client.post(`/api/backups/${old?.id}/restore`, { databaseId: 'gone', ...input })).body.error.code
  assert.equal(await restore({ mode: 'new', dbname: 'copy', ownership: true }), 'not-found')
  const existing = { confirm: 'shop', safetyBackup: true, ownership: true }
  assert.equal(await restore({ mode: 'replace', ...existing }), 'confirm-password')
  assert.equal(await restore({ mode: 'add', ...existing }), 'confirm-password')
  assert.equal((await client.post('/api/confirm-password', { password: 'wrong' })).status, 403)
  assert.equal((await client.post('/api/confirm-password', { password: USER.password })).status, 200)
  assert.equal((await client.post('/api/settings/encryption/key')).status, 200)
})

test('two-factor sign-in: codes work once, recovery codes work once', async () => {
  const started = await client.post('/api/account/totp')
  const { secret } = started.body
  assert.match(started.body.uri, /^otpauth:\/\/totp\/Postgres%20Backup:mo\?secret=/)
  assert.equal((await client.post('/api/account/totp/confirm', { code: '000000' })).status, 422)
  const step = currentStep()
  const on = await client.post('/api/account/totp/confirm', { code: totpCode(secret, step - 1) })
  assert.equal(on.status, 200)
  const [recovery] = on.body.recoveryCodes as string[]

  const enter = async (code: string, ip: string) => {
    const visitor = app.visitor()
    const first = await visitor.post('/api/login', USER, { 'X-Forwarded-For': ip })
    assert.equal(first.body.next, 'second-factor')
    // Half signed in is not signed in.
    assert.equal((await visitor.get('/api/overview')).status, 401)
    const second = await visitor.post('/api/login/2fa', { code }, { 'X-Forwarded-For': ip })
    return { visitor, status: second.status }
  }
  const good = await enter(totpCode(secret, step), '192.0.2.1')
  assert.equal(good.status, 200)
  assert.equal((await good.visitor.get('/api/overview')).status, 200)
  assert.equal((await enter(totpCode(secret, step), '192.0.2.2')).status, 401, 'the same code again')
  assert.equal((await enter(recovery!.toUpperCase(), '192.0.2.3')).status, 200)
  assert.equal((await enter(recovery!, '192.0.2.4')).status, 401, 'the same recovery code again')

  // Knowing the password does not reset the count, so codes cannot be guessed for ever.
  const attacker = app.visitor()
  let stopped = 0
  for (let index = 0; index < 8; index++) {
    const from = { 'X-Forwarded-For': '192.0.2.66' }
    const first = await attacker.post('/api/login', USER, from)
    const second = await attacker.post('/api/login/2fa', { code: '123456' }, from)
    if (first.status === 429 && second.status === 429) stopped++
  }
  assert.ok(stopped >= 4, `stopped ${stopped} times`)
  assert.equal((await client.delete('/api/account/totp')).status, 200)
})

test('a new password signs out every other device', async () => {
  const other = app.visitor()
  assert.equal((await other.post('/api/login', USER, { 'X-Forwarded-For': '192.0.2.90' })).status, 200)
  assert.equal((await client.get('/api/account/sessions')).body.length >= 2, true)
  const next = 'another long passphrase'
  assert.equal((await client.put('/api/account/password', { current: 'wrong', next })).status, 403)
  assert.equal((await client.put('/api/account/password', { current: USER.password, next })).status, 200)
  assert.equal((await other.get('/api/overview')).status, 401)
  assert.equal((await client.get('/api/overview')).status, 200)
  await client.put('/api/account/password', { current: next, next: USER.password })
})

test('saved secrets never reach the browser', async () => {
  const secrets = ['pg-secret-1', 'smtp-secret-2', 'https://hooks.example/secret-3', 'webhook-secret']
  await client.post('/api/databases', {
    name: 'Shop',
    host: 'db.example',
    port: 5432,
    dbname: 'shop',
    username: 'app',
    password: secrets[0],
    sslMode: 'require',
  })
  const email = {
    enabled: true,
    host: 'mail.example',
    port: 587,
    security: 'starttls',
    username: 'me',
    password: secrets[1],
    from: 'a@example.com',
    to: ['b@example.com'],
  }
  const webhook = { enabled: true, url: secrets[2], style: 'slack' }
  assert.equal(
    (await client.put('/api/settings/notifications', { email, webhook, onSuccess: false })).status,
    200,
  )
  for (const path of ['databases', 'overview', 'settings', 'schedules', 'runs', 'audit', 'system']) {
    const text = JSON.stringify((await client.get(`/api/${path}`)).body)
    for (const secret of secrets) assert.ok(!text.includes(secret), `${secret} in ${path}`)
  }
  const stored =
    JSON.stringify(app.services.db.all('SELECT * FROM databases')) +
    JSON.stringify(app.services.db.all('SELECT * FROM settings'))
  for (const secret of secrets) assert.ok(!stored.includes(secret), `${secret} is not encrypted`)
})

test('a saved password is not sent to another server', async () => {
  const [shop] = (await client.get('/api/databases')).body
  const { id, name, host, port, dbname, username, sslMode } = shop
  const same = { name, host, port, dbname, username, sslMode }
  const elsewhere = await client.put(`/api/databases/${id}`, { ...same, host: 'evil.example' })
  assert.equal(elsewhere.status, 422)
  assert.ok(elsewhere.body.error.fields.password)
  const probe = await client.post('/api/databases/test', { ...same, id, host: 'evil.example' })
  assert.equal(probe.body.error.code, 'password-needed')
  assert.equal((await client.put(`/api/databases/${id}`, { ...same, dbname: 'shop2' })).status, 200)
  const { email, webhook } = (await client.get('/api/settings')).body.notifications
  const { hasPassword, ...rest } = email
  assert.equal(hasPassword, true)
  const mail = await client.post('/api/settings/notifications/test', {
    email: { ...rest, host: 'evil.example' },
    webhook: { enabled: false, style: webhook.style },
    onSuccess: false,
  })
  assert.equal(mail.body.error.code, 'secret-needed')
})

test('signing out ends the session on the server', async () => {
  const visitor = app.visitor()
  await visitor.post('/api/login', USER, { 'X-Forwarded-For': '192.0.2.91' })
  const cookies = new Map(visitor.cookies)
  assert.equal((await visitor.post('/api/logout')).status, 200)
  assert.equal(visitor.cookies.size, 0)
  for (const [name, value] of cookies) visitor.cookies.set(name, value)
  assert.equal((await visitor.get('/api/overview')).status, 401)
})

test('important actions are written down', async () => {
  const actions = new Set(
    (await client.get('/api/audit?limit=200')).body.items.map((entry: { action: string }) => entry.action),
  )
  for (const action of [
    'account.created',
    'login',
    'login.failed',
    'logout',
    'password.changed',
    'two-factor.on',
    'database.created',
    'settings.changed',
    'encryption.key-shown',
  ]) {
    assert.ok(actions.has(action), action)
  }
})

test('a cookie from before a move does not hide the new one', async () => {
  const visitor = app.visitor()
  await visitor.post('/api/login', USER)
  for (const prefix of ['__Host-', '__Secure-']) visitor.cookies.set(`${prefix}postgres-backup`, 'gone')
  assert.equal((await visitor.get('/api/session')).body.state, 'signed-in')
})

test('under a sub-path everything works, with and without the prefix', async () => {
  const sub = await startTestApp({
    toolbox: noTools,
    env: { APP_BASE_PATH: '/tools/backup/', APP_TITLE: '<b>"Mine"' },
  })
  try {
    const visitor = await sub.signedIn()
    assert.equal((await visitor.get('/api/session')).body.state, 'signed-in')
    const root = `http://127.0.0.1:${sub.port}`
    assert.equal((await fetch(`${root}/health`)).status, 200)
    assert.equal(
      (await fetch(`${root}/tools/backup`, { redirect: 'manual' })).headers.get('location'),
      '/tools/backup/',
    )
    const cookie = (await visitor.post('/api/login', USER)).headers.get('set-cookie')
    assert.match(cookie!, /Path=\/tools\/backup\//)
  } finally {
    await sub.stop()
  }
})

/** fetch() tidies up paths before it sends them, so these are sent as they are. */
function rawGet(path: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const call = request({ host: '127.0.0.1', port: app.port, path }, (response) => {
      let body = ''
      response.setEncoding('utf8').on('data', (chunk) => {
        body += chunk
      })
      response.on('end', () => resolve({ status: response.statusCode ?? 0, body }))
    })
    call.on('error', reject)
    call.end()
  })
}
