import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Backups, slugify } from '../../server/data/backups.ts'
import { kindOf, legacyStamp, readManifest } from '../../server/data/find-files.ts'
import { Db } from '../../server/db/index.ts'
import { unescapeXml } from '../../server/offsite/s3.ts'

test('a record can never point outside the backup folder', () => {
  const backups = new Backups(new Db(':memory:'), '/srv/backups')
  assert.equal(backups.file({ path: 'shop/a.dump' }), '/srv/backups/shop/a.dump')
  for (const path of ['../data/app.db', '/etc/passwd', 'shop/../../x', '', '.', '../backups-old/a.dump']) {
    assert.throws(() => backups.file({ path }), /outside the backup folder/, path)
  }
})

test('names of databases become safe names of folders', () => {
  const names = {
    Shop: 'shop',
    'My Shop (live)': 'my-shop-live',
    '../../etc': 'etc',
    'Größe & Café': 'gro-e-cafe',
    قاعدة: 'database',
    '...': 'database',
    [`x${'y'.repeat(100)}`]: `x${'y'.repeat(59)}`,
  }
  for (const [name, slug] of Object.entries(names)) assert.equal(slugify(name), slug)
})

test('the name of a file says what kind of backup it is', () => {
  assert.deepEqual(kindOf('a.dump'), { format: 'custom', compression: 'unknown', encrypted: 0 })
  assert.deepEqual(kindOf('a.sql.gz.age'), { format: 'plain', compression: 'gzip', encrypted: 1 })
  assert.deepEqual(kindOf('a.SQL'), { format: 'plain', compression: 'none', encrypted: 0 })
  for (const name of ['a.dump.json', 'a.txt', 'dump', '.age', 'a.zip']) assert.equal(kindOf(name), null, name)
})

test('reads the time in the file names of version 1', () => {
  const found = legacyStamp('my_shop_nightly_20260301_031500.sql')
  assert.equal(found?.prefix, 'my_shop_nightly')
  assert.equal(found?.at, new Date(2026, 2, 1, 3, 15).getTime())
  for (const name of ['shop.sql', 'shop_20261399_031500.sql', 'shop_20260301.sql']) {
    assert.equal(legacyStamp(name), null, name)
  }
})

test('a damaged or foreign manifest is ignored', () => {
  const good = {
    id: 'bak_23456789bcdfgh',
    createdAt: '2026-12-23T03:00:00.000Z',
    database: { name: 'Shop', host: 'db', port: 5432, dbname: 'shop' },
    schedule: null,
    compression: 'gzip',
    sizeBytes: 10,
    sha256: null,
    serverVersion: '17.6',
    toolVersion: '17.6',
    encoding: 'UTF8',
    contents: null,
  }
  assert.equal(readManifest(JSON.stringify(good))?.database.name, 'Shop')
  for (const text of ['', '{', '[]', 'null', JSON.stringify({ ...good, id: '../../x' })]) {
    assert.equal(readManifest(text), null, text)
  }
})

test('names from a storage service are read back exactly', () => {
  assert.equal(unescapeXml('a&amp;b&lt;c&gt;&quot;&apos;&#39;&#x27;&unknown;'), `a&b<c>"'''&unknown;`)
  assert.equal(unescapeXml('&amp;lt;'), '&lt;')
})
