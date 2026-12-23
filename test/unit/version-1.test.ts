import assert from 'node:assert/strict'
import { createCipheriv, randomBytes } from 'node:crypto'
import { test } from 'node:test'
import {
  fiveFields,
  type LegacyJob,
  optionsFor,
  readPassword,
  retentionFor,
} from '../../server/legacy/import.ts'
import { keepsEverything } from '../../shared/retention.ts'

const job = (config: Partial<LegacyJob['config']>) =>
  ({ name: 'nightly', config: { db: 'shop', ...config } }) as LegacyJob

test('schedules lose the field for seconds', () => {
  assert.equal(fiveFields('0 30 3 * * *'), '30 3 * * *')
  assert.equal(fiveFields('  30 3  * * 1-5 '), '30 3 * * 1-5')
})

test('passwords open with the old key only', () => {
  const key = randomBytes(32)
  const iv = randomBytes(16)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const encrypted = cipher.update('geheim', 'utf8', 'hex') + cipher.final('hex')
  const encryptedPassword = {
    iv: iv.toString('hex'),
    encrypted,
    authTag: cipher.getAuthTag().toString('hex'),
  }
  assert.equal(readPassword(job({ encryptedPassword }), key.toString('hex')), 'geheim')
  assert.equal(readPassword(job({ encryptedPassword }), randomBytes(32).toString('hex')), undefined)
  assert.equal(readPassword(job({ encryptedPassword }), undefined), undefined)
  assert.equal(readPassword(job({ password: 'plain' }), undefined), 'plain')
  assert.equal(readPassword(job({}), undefined), null)
})

test('what works differently is said out loud', () => {
  const notes: string[] = []
  const options = optionsFor(
    job({ format: 'plain', outputStyle: 'navicat', onlySchema: 'app_*', extraArgs: '--file=/tmp/x' }),
    notes,
  )
  assert.deepEqual([options.format, options.portable, options.includeSchemas], ['plain', true, []])
  assert.match(notes[0]!, /all schemas instead of “app_\*”/)
  assert.match(notes[0]!, /Navicat style/)
  assert.match(notes[0]!, /--file=\/tmp\/x/)

  const same: string[] = []
  assert.equal(optionsFor(job({ format: 'custom', onlySchema: 'sales' }), same).includeSchemas[0], 'sales')
  assert.deepEqual(same, [])
})

test('a clean-up that would have deleted everything now keeps everything', () => {
  const rules = (cleanup: LegacyJob['config']['cleanup']) => retentionFor(job({ cleanup }))
  assert.ok(keepsEverything(retentionFor(job({}))))
  assert.ok(keepsEverything(rules({ enabled: false, method: 'days', retentionDays: 7 })))
  assert.ok(keepsEverything(rules({ enabled: true, method: 'count', retentionCount: 0 })))
  assert.equal(rules({ enabled: true, method: 'days', retentionDays: 7, retentionCount: 3 }).keepLast, 0)
  assert.equal(rules({ enabled: true, method: 'count', retentionDays: 7, retentionCount: 3 }).keepLast, 3)
})

test('the rule for all files of version 1 counts for jobs without a rule of their own', () => {
  const rules = (cleanup?: LegacyJob['config']['cleanup']) => {
    const { keepDays, keepLast } = retentionFor(job({ cleanup }), 14)
    return [keepDays, keepLast]
  }
  assert.deepEqual(rules(), [14, 0])
  assert.deepEqual(rules({ enabled: false, method: 'days', retentionDays: 30 }), [14, 0])
  assert.deepEqual(rules({ enabled: true, method: 'count', retentionCount: 0 }), [14, 0])
  assert.deepEqual(rules({ enabled: true, method: 'days', retentionDays: 30 }), [30, 0])
  assert.deepEqual(rules({ enabled: true, method: 'count', retentionCount: 5 }), [0, 5])
})
