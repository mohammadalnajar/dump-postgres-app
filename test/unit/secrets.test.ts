import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Throttle } from '../../server/auth/throttle.ts'
import { Db } from '../../server/db/index.ts'
import { loadMasterKey, SecretBox } from '../../server/lib/crypto.ts'
import { hashPassword, verifyPassword, wasteTime } from '../../server/lib/password.ts'
import { base32Decode, base32Encode, matchTotp, totpCode } from '../../server/lib/totp.ts'
import { passwordProblem } from '../../shared/password.ts'

test('a sealed secret only opens with its key, in its own place, unchanged', () => {
  const box = new SecretBox(Buffer.alloc(32, 1))
  const sealed = box.seal('p@ss wörd', 'database:1:password')
  assert.equal(box.open(sealed, 'database:1:password'), 'p@ss wörd')
  assert.notEqual(box.seal('p@ss wörd', 'database:1:password'), sealed)
  assert.throws(() => box.open(sealed, 'database:2:password'))
  assert.throws(() => new SecretBox(Buffer.alloc(32, 2)).open(sealed, 'database:1:password'))
  const bytes = Buffer.from(sealed.slice(3), 'base64url')
  for (let at = 0; at < bytes.length; at++) {
    const changed = Buffer.from(bytes)
    changed[at]! ^= 1
    assert.throws(() => box.open(`v1.${changed.toString('base64url')}`, 'database:1:password'), `byte ${at}`)
  }
})

test('the key is made once and only its owner can read it', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pgb-unit-'))
  t.after(() => rmSync(dir, { recursive: true }))
  // With data but without the key, a new key would only hide what is wrong.
  assert.throws(() => loadMasterKey(dir, undefined, false), /secret\.key is gone/)
  assert.equal(existsSync(join(dir, 'secret.key')), false)
  const made = loadMasterKey(dir, undefined, true)
  assert.equal(statSync(join(dir, 'secret.key')).mode & 0o777, 0o600)
  assert.deepEqual(loadMasterKey(dir, undefined, false).key, made.key)
  const other = Buffer.alloc(32, 7)
  assert.deepEqual(loadMasterKey(dir, other.toString('hex'), false).key, other)
  assert.deepEqual(loadMasterKey(dir, other.toString('base64'), false).key, other)
  for (const key of ['short', 'x'.repeat(64), 'a'.repeat(63)]) {
    assert.throws(() => loadMasterKey(dir, key, true), /32 random bytes/)
  }
})

test('passwords are checked, also when an accent is typed in another way', async () => {
  const stored = await hashPassword('café au lait 42')
  assert.equal(await verifyPassword('cafe\u0301 au lait 42', stored), true)
  assert.equal(await verifyPassword('cafe au lait 42', stored), false)
  assert.notEqual(await hashPassword('café au lait 42'), stored)
  assert.equal(await verifyPassword('x', ''), false)
  assert.equal(await verifyPassword('x', '$2b$12$something'), false)
})

test('a rush at the door does not change the answer for unknown names afterwards', async () => {
  const crowd = Array.from({ length: 20 }, () => hashPassword('somebody'))
  await assert.rejects(wasteTime('guess'), /Too many people/)
  await Promise.all(crowd)
  assert.equal(await wasteTime('guess'), false)
})

test('weak passwords are refused with a reason', () => {
  for (const [password, reason] of [
    ['short', /at least 12/],
    ['aaaaaaaaaaaaaaaa', /different characters/],
    ['Password12345!', /well-known/],
    ['mohammed-2026!', /username/],
  ] as const) {
    assert.match(passwordProblem(password, 'mohammed')!, reason)
  }
  assert.equal(passwordProblem('correct horse battery', 'mo'), null)
})

test('two-factor codes match the examples of RFC 6238', () => {
  const secret = base32Encode(Buffer.from('12345678901234567890'))
  const examples = {
    59: '287082',
    1111111109: '081804',
    1111111111: '050471',
    1234567890: '005924',
    2000000000: '279037',
    20000000000: '353130',
  }
  for (const [seconds, code] of Object.entries(examples)) {
    assert.equal(totpCode(secret, Math.floor(Number(seconds) / 30)), code)
  }
  assert.equal(base32Encode(Buffer.from('foobar')), 'MZXW6YTBOI')
  assert.equal(base32Decode('mzxw 6ytb-oi==').toString(), 'foobar')
})

test('a two-factor code works once, and with a clock that is a little off', () => {
  const secret = base32Encode(Buffer.alloc(20, 9))
  const now = 1_800_000_000_000
  const step = now / 30_000
  for (const offset of [-1, 0, 1])
    assert.equal(matchTotp(secret, totpCode(secret, step + offset), 0, now), step + offset)
  for (const offset of [-2, 2]) assert.equal(matchTotp(secret, totpCode(secret, step + offset), 0, now), null)
  assert.equal(matchTotp(secret, totpCode(secret, step), step, now), null, 'a second time')
  assert.equal(matchTotp(secret, totpCode(secret, step - 1), step, now), null, 'an older one afterwards')
  assert.equal(matchTotp(secret, '12345', 0, now), null)
})

test('guessing passwords gets slower and slower', () => {
  const throttle = new Throttle(new Db(':memory:'))
  const MINUTE = 60_000
  const from: ['address', string][] = [['address', '10.0.0.9']]
  let now = 1_800_000_000_000
  const waits: number[] = []
  for (let attempt = 0; attempt < 16; attempt++) {
    throttle.fail(from, now)
    const wait = throttle.wait(from, now)
    waits.push(wait / MINUTE)
    now += wait
  }
  assert.deepEqual(waits, [0, 0, 0, 0, 0.5, 1, 2, 4, 8, 16, 32, 60, 60, 60, 60, 60])
  assert.equal(throttle.wait([['address', '10.0.0.8']], now), 0)
  throttle.clearAll()
  assert.equal(throttle.wait(from, now - MINUTE), 0)
})

test('an attack from many addresses cannot lock the owner out for long', () => {
  const throttle = new Throttle(new Db(':memory:'))
  const now = 1_800_000_000_000
  for (let attempt = 0; attempt < 1000; attempt++) throttle.fail([['account', 'mo']], now)
  assert.equal(throttle.wait([['account', 'mo']], now), 5 * 60_000)
})
