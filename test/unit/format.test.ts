import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  formatBytes,
  formatContents,
  formatDuration,
  formatRelative,
  joinWords,
  plural,
} from '../../shared/format.ts'

test('sizes have three digits and never say "1000 KB"', () => {
  const sizes: [number, string][] = [
    [0, '0 B'],
    [999, '999 B'],
    [1000, '1 KB'],
    [1234, '1.23 KB'],
    [12_345, '12.3 KB'],
    [999_499, '999 KB'],
    [999_600, '1 MB'],
    [123_456_789, '123 MB'],
    [5_000_000_000_000, '5 TB'],
    [-1, '–'],
    [Number.NaN, '–'],
  ]
  for (const [bytes, text] of sizes) assert.equal(formatBytes(bytes), text)
})

test('durations carry over to the next unit', () => {
  const times: [number, string][] = [
    [0, 'under a second'],
    [1499, '1 s'],
    [59_400, '59 s'],
    [59_600, '1 min'],
    [61_000, '1 min 1 s'],
    [3_599_600, '1 h'],
    [5_400_000, '1 h 30 min'],
  ]
  for (const [ms, text] of times) assert.equal(formatDuration(ms), text)
})

test('times from now', () => {
  const MINUTE = 60_000
  const times: [number, string][] = [
    [0, 'just now'],
    [-5 * MINUTE, '5 min ago'],
    [5 * MINUTE, 'in 5 min'],
    [-60 * MINUTE, '1 h ago'],
    [-26 * 60 * MINUTE, '26 h ago'],
    [-3 * 24 * 60 * MINUTE, '3 days ago'],
  ]
  for (const [offset, text] of times) assert.equal(formatRelative(1e12 + offset, 1e12), text)
})

test('lists and numbers in words', () => {
  assert.equal(joinWords([]), '')
  assert.equal(joinWords(['a']), 'a')
  assert.equal(joinWords(['a', 'b', 'c']), 'a, b and c')
  assert.equal(plural(1, 'table'), '1 table')
  assert.equal(formatContents({ tables: 1, rows: 1200 }), '1 table with 1,200 rows')
  assert.equal(formatContents({ tables: 0, rows: 0 }), '0 tables with 0 rows')
  assert.equal(formatContents({ tables: 3, rows: null }), '3 tables', 'nobody counted the rows')
  assert.equal(formatContents({ tables: 0, rows: 5 }), '5 rows', 'a backup with only rows')
  assert.equal(plural(12_500, 'row'), '12,500 rows')
})
