import assert from 'node:assert/strict'
import { test } from 'node:test'
import { SqlScanner } from '../../server/pg/sql-scanner.ts'

const header = (type: string, name: string, schema = 'public', prefix = '') =>
  `--\n-- ${prefix}Name: ${name}; Type: ${type}; Schema: ${schema}; Owner: app\n--\n\n`
const table = (name: string) =>
  `${header('TABLE', name)}CREATE TABLE public.${name} (\n    id integer\n);\n\n\n`
const data = (name: string, rows: string[], schema = 'public') =>
  `${header('TABLE DATA', name, schema, 'Data for ')}COPY ${schema}.${name} (id) FROM stdin;\n${rows.map((row) => `${row}\n`).join('')}\\.\n\n\n`
const START = '--\n-- PostgreSQL database dump\n--\n\n\\restrict abc\n\nSET client_encoding = "UTF8";\n\n'
const END = '--\n-- PostgreSQL database dump complete\n--\n\n\\unrestrict abc\n\n'

function scan(text: string | Buffer, chunk = 1 << 20) {
  const bytes = Buffer.from(text)
  const scanner = new SqlScanner()
  for (let at = 0; at < bytes.length; at += chunk) scanner.push(bytes.subarray(at, at + chunk))
  return scanner.finish()
}

test('counts tables and rows, however the text is cut into pieces', () => {
  const text =
    START +
    table('a') +
    table('b') +
    data('a', ['1', '\\\\.', '', 'CREATE TABLE x (', '-- PostgreSQL database dump complete']) +
    data('b', []) +
    END
  for (const chunk of [1, 2, 3, 7, 64, 4096]) {
    const found = scan(text, chunk)
    assert.deepEqual([found.complete, found.tables, found.rows, found.ownRows], [true, 2, 5, 5], `${chunk}`)
  }
})

test('a file that was cut off is never complete', () => {
  const text = START + table('a') + data('a', ['1', '2', '3']) + END
  const end = text.lastIndexOf('-- PostgreSQL database dump complete')
  for (let length = 0; length <= end; length++) assert.equal(scan(text.slice(0, length)).complete, false)
})

test('text in functions and comments is not counted', () => {
  const text = `${START}${header('FUNCTION', 'f()')}CREATE FUNCTION public.f() RETURNS void
    LANGUAGE plpgsql
    AS $$
BEGIN
CREATE TABLE IF NOT EXISTS x (id int);
INSERT INTO x VALUES (1);
CREATE EXTENSION postgis;
/*
COPY x FROM stdin;
-- PostgreSQL database dump complete
*/
END $$;

${table('a')}${data('a', ['1'])}`
  const cut = scan(text)
  assert.deepEqual([cut.complete, cut.tables, cut.rows], [false, 1, 1])
  assert.deepEqual(cut.extensions, [])
  assert.equal(scan(text + END).complete, true)
})

test('rows in tables of an extension are counted apart', () => {
  const text = START + table('a') + data('a', ['1']) + data('spatial_ref_sys', ['900001', '900002']) + END
  const found = scan(text)
  assert.deepEqual([found.tables, found.rows, found.ownRows], [1, 3, 1])
})

test('INSERT statements have no exact number of rows', () => {
  const inserts = `${header('TABLE DATA', 'a', 'public', 'Data for ')}INSERT INTO public.a (id) VALUES\n\t(1),\n\t(2);\n\n`
  const found = scan(START + table('a') + inserts + END)
  assert.deepEqual([found.complete, found.rows, found.ownRows], [true, null, null])
})

test('very long rows and Windows line ends', () => {
  const long = 'x'.repeat(300_000)
  assert.equal(scan(START + table('a') + data('a', [long, long]) + END, 65_536).rows, 2)
  const windows = scan((START + table('a') + data('a', ['1', '2']) + END).replaceAll('\n', '\r\n'))
  assert.deepEqual([windows.complete, windows.tables, windows.rows], [true, 1, 2])
})

test('extensions, with names that need quotes', () => {
  const extension = (name: string, sql: string) => `${header('EXTENSION', name, '-')}${sql}\n\n`
  const text =
    START +
    extension('plpgsql', 'CREATE EXTENSION IF NOT EXISTS plpgsql WITH SCHEMA pg_catalog;') +
    extension('uuid-ossp', 'CREATE EXTENSION IF NOT EXISTS "uuid-ossp" WITH SCHEMA "Größe ""1""";') +
    extension('hstore', 'CREATE EXTENSION hstore;') +
    END
  assert.deepEqual(scan(text, 5).extensions, [
    { name: 'uuid-ossp', schema: 'Größe "1"' },
    { name: 'hstore', schema: null },
  ])
})

test('recognises the broken files of version 1', () => {
  assert.equal(scan('/*\n Navicat Premium Data Transfer\n*/\nCREATE TABLE a (id int);\n').navicat, true)
  assert.equal(scan(START + data('a', ['Navicat Premium Data Transfer']) + END).navicat, false)
})
