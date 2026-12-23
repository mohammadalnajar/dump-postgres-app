import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseRange } from '../../server/http/download.ts'
import { type Ctx, clientIp, throttleAddress } from '../../server/http/request.ts'
import { DEFAULT_DUMP_OPTIONS } from '../../shared/options.ts'
import { databaseInput, dumpOptions, offsiteInput, scheduleInput } from '../../shared/schemas.ts'

const visitor = (peer: string, forwarded?: string) =>
  ({
    env: { incoming: { socket: { remoteAddress: peer } } },
    req: { header: (name: string) => (name === 'x-forwarded-for' ? forwarded : undefined) },
  }) as unknown as Ctx

test('only addresses that our own proxies added are believed', () => {
  assert.equal(clientIp(visitor('::ffff:10.0.0.1'), 0), '10.0.0.1')
  assert.equal(clientIp(visitor('10.0.0.1', '6.6.6.6'), 0), '10.0.0.1')
  assert.equal(clientIp(visitor('10.0.0.1', '6.6.6.6, 203.0.113.7'), 1), '203.0.113.7')
  assert.equal(clientIp(visitor('10.0.0.1', '6.6.6.6, 203.0.113.7, 10.0.0.2'), 2), '203.0.113.7')
  assert.equal(clientIp(visitor('10.0.0.1'), 1), '10.0.0.1')
})

test('one household counts as one address', () => {
  assert.equal(throttleAddress('203.0.113.7'), '203.0.113.7')
  assert.equal(throttleAddress('2001:DB8:1:2:aaaa::1'), '2001:db8:1:2::/64')
  assert.equal(throttleAddress('2001:0db8:0001:0002:ffff:ffff:ffff:ffff'), '2001:db8:1:2::/64')
  assert.equal(throttleAddress('2001:db8::1'), '2001:db8:0:0::/64')
  assert.equal(throttleAddress('::1'), '0:0:0:0::/64')
})

test('parts of a download', () => {
  const ranges: [string | undefined, ReturnType<typeof parseRange>][] = [
    [undefined, null],
    ['bytes=0-', { start: 0, end: 99 }],
    ['bytes=10-19', { start: 10, end: 19 }],
    ['bytes=90-500', { start: 90, end: 99 }],
    ['bytes=-10', { start: 90, end: 99 }],
    ['bytes=-500', { start: 0, end: 99 }],
    ['bytes=100-', 'invalid'],
    ['bytes=-0', 'invalid'],
    // Several ranges are allowed to be answered with the whole file.
    ['bytes=0-1,5-6', null],
    ['bytes=-', null],
    ['lines=1-2', null],
  ]
  for (const [header, expected] of ranges) assert.deepEqual(parseRange(header, 100), expected, header)
})

const messages = (result: { error?: { issues: { path: PropertyKey[]; message: string }[] } }) =>
  Object.fromEntries((result.error?.issues ?? []).map((issue) => [issue.path.join('.'), issue.message]))

test('a form says everything that is wrong at once', () => {
  const found = messages(
    databaseInput.safeParse({
      name: ' ',
      host: 'db example',
      port: 99999,
      dbname: 'shop\nx',
      username: 'app',
      sslMode: 'prefer',
      sslRootCert: 'hello',
    }),
  )
  assert.deepEqual(Object.keys(found), ['name', 'host', 'port', 'dbname', 'sslRootCert'])
  assert.equal(found.port, 'A port is between 1 and 65535.')
})

test('combinations that cannot work are refused', () => {
  const plain = { ...DEFAULT_DUMP_OPTIONS, format: 'plain' }
  assert.ok(messages(dumpOptions.safeParse({ ...DEFAULT_DUMP_OPTIONS, portable: true })).portable)
  assert.ok(messages(dumpOptions.safeParse({ ...plain, compression: 'zstd' })).compression)
  assert.deepEqual(messages(dumpOptions.safeParse({ ...plain, compression: 'gzip', portable: true })), {})
})

test('addresses that the app calls must be web addresses', () => {
  const heartbeat = scheduleInput.shape.heartbeatUrl
  const endpoint = offsiteInput.shape.endpoint
  for (const url of ['file:///etc/passwd', 'javascript:alert(1)', 'ftp://x', 'example.com', '//x']) {
    assert.equal(heartbeat.safeParse(url).success, false, url)
    assert.equal(endpoint.safeParse(url).success, false, url)
  }
  assert.equal(heartbeat.safeParse('https://hc-ping.com/abc').success, true)
  assert.equal(heartbeat.safeParse(null).success, true)
})
