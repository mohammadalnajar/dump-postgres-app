import { type ChildProcess, execFileSync, spawn } from 'node:child_process'
import { chownSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { type PgTarget, pgEnv } from '../../server/pg/connection.ts'
import { runSql } from '../../server/pg/probe.ts'
import { Toolbox } from '../../server/pg/tools.ts'

const PASSWORD = 'it\'s a "test" p@ss=word\\'

export interface TestPostgres {
  toolbox: Toolbox
  target: (dbname?: string, username?: string) => PgTarget
  sql: (sql: string, dbname?: string, username?: string) => Promise<string>
  createDatabase: (name: string, setup?: string) => Promise<PgTarget>
  stop: () => Promise<void>
}

/**
 * A PostgreSQL server for the tests. By default a new one is started from the
 * installed programs. With TEST_PG_PORT the tests use a server that is already
 * running (TEST_PG_HOST, TEST_PG_PASSWORD, superuser "postgres"), which is how
 * every supported version gets tested.
 */
export async function startPostgres(): Promise<TestPostgres> {
  const toolbox = await Toolbox.discover((process.env.PG_BIN_DIRS ?? '').split(':').filter(Boolean))
  const external = process.env.TEST_PG_PORT
  const server = external
    ? {
        host: process.env.TEST_PG_HOST ?? '127.0.0.1',
        port: Number(external),
        password: process.env.TEST_PG_PASSWORD ?? '',
      }
    : await startServer(toolbox)

  const target = (dbname = 'postgres', username = 'postgres'): PgTarget => ({
    host: server.host,
    port: server.port,
    dbname,
    username,
    password: username === 'postgres' ? server.password : PASSWORD,
    sslMode: 'prefer',
    sslRootCert: null,
  })
  const sql = (text: string, dbname?: string, username?: string) =>
    runSql(toolbox.newest, pgEnv(target(dbname, username), '/tmp'), text)

  await sql(`
    DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app') THEN CREATE ROLE app; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'reader') THEN CREATE ROLE reader; END IF;
    END $$;
    ALTER ROLE app LOGIN CREATEDB PASSWORD ${literal(PASSWORD)};`)

  const made: string[] = []
  return {
    toolbox,
    target,
    sql,
    createDatabase: async (name, setup) => {
      await sql(`DROP DATABASE IF EXISTS "${name}";`)
      await sql(`CREATE DATABASE "${name}" OWNER app;`)
      made.push(name)
      if (setup) await sql(`SET search_path = public;\n${setup}`, name)
      return target(name, 'app')
    },
    stop: async () => {
      if ('stop' in server) return server.stop()
      for (const name of made) await sql(`DROP DATABASE IF EXISTS "${name}";`).catch(() => {})
    },
  }
}

const literal = (text: string) => `E'${text.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`

async function startServer(toolbox: Toolbox) {
  const tools = toolbox.sandbox
  if (!tools) throw new Error('These tests need a PostgreSQL server: install one, or set TEST_PG_PORT.')
  const user = process.getuid?.() === 0 ? unprivileged() : undefined
  const dir = mkdtempSync('/tmp/pgb-test-')
  const passwordFile = join(dir, 'password')
  writeFileSync(passwordFile, PASSWORD)
  if (user) for (const path of [dir, passwordFile]) chownSync(path, user.uid, user.gid)
  const data = join(dir, 'data')
  const env = { PATH: process.env.PATH, LC_ALL: 'C' }
  execFileSync(
    join(tools.dir, 'initdb'),
    [
      '-D',
      data,
      '-U',
      'postgres',
      `--pwfile=${passwordFile}`,
      '--auth=scram-sha-256',
      '-E',
      'UTF8',
      '--no-locale',
      '--no-sync',
    ],
    { ...user, env, stdio: 'ignore' },
  )
  const port = await freePort()
  const settings = [
    'listen_addresses=127.0.0.1',
    `port=${port}`,
    'fsync=off',
    'full_page_writes=off',
    'shared_buffers=32MB',
  ]
  const child: ChildProcess = spawn(
    join(tools.dir, 'postgres'),
    ['-D', data, '-k', dir, ...settings.flatMap((setting) => ['-c', setting])],
    { ...user, env, stdio: 'ignore' },
  )
  const ended = new Promise((resolve) => child.once('exit', resolve))
  const server = { host: '127.0.0.1', port, password: PASSWORD }
  const check = pgEnv(
    { ...server, dbname: 'postgres', username: 'postgres', sslMode: 'disable', sslRootCert: null },
    dir,
  )
  for (let attempt = 0; ; attempt++) {
    try {
      await runSql(tools, check, 'SELECT 1;')
      break
    } catch (error) {
      if (attempt > 100) throw error
      await sleep(100)
    }
  }
  return {
    ...server,
    stop: async () => {
      child.kill('SIGQUIT')
      await ended
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

function unprivileged() {
  const fields = readFileSync('/etc/passwd', 'utf8')
    .split('\n')
    .find((line) => /^(postgres|nobody):/.test(line))
    ?.split(':')
  return { uid: Number(fields?.[2]), gid: Number(fields?.[3]) }
}

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number }
      server.close(() => resolve(port))
    })
  })
}

/** Values that a careless tool changes: leading zeros, "t" and "f", backslashes, quotes, NULLs, bytes. */
export const TRICKY_DATA = `
  SET ROLE app;
  CREATE TABLE customers (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    name text NOT NULL,
    phone text,
    active boolean NOT NULL DEFAULT true,
    grade char(1),
    path text,
    notes jsonb,
    avatar bytea,
    joined timestamptz NOT NULL DEFAULT '2026-01-02 03:04:05.678901+00'
  );
  INSERT INTO customers (name, phone, active, grade, path, notes, avatar) VALUES
    ('Zoë "Z" O''Neil', '0612345678', true, 't', E'C:\\\\temp\\\\new', '{"a": [1, null, "\\\\u00e9"]}', '\\x00ff10'),
    (E'tab\\there', '007', false, 'f', NULL, NULL, NULL),
    (E'line\\nbreak; DROP TABLE customers; --', '1e5', true, NULL, '\\N', '[]', '');
  CREATE TABLE "User" ("Id" int PRIMARY KEY, "E-mail" text);
  CREATE SCHEMA sales;
  CREATE TABLE sales.orders (
    id int PRIMARY KEY,
    customer_id bigint NOT NULL REFERENCES customers (id),
    total numeric(12, 2) NOT NULL CHECK (total >= 0)
  );
  INSERT INTO sales.orders SELECT n, 1 + n % 3, n * 1.10 FROM generate_series(1, 500) n;
  CREATE INDEX orders_customer ON sales.orders (customer_id);
  CREATE MATERIALIZED VIEW sales.totals AS SELECT customer_id, sum(total) AS total FROM sales.orders GROUP BY 1;
  CREATE FUNCTION sales.order_count(bigint) RETURNS bigint LANGUAGE sql STABLE
    AS $fn$ SELECT count(*) FROM sales.orders WHERE customer_id = $1; $fn$;
  CREATE FUNCTION sales.looks_like_a_dump() RETURNS text LANGUAGE sql
    AS $fn$ /*
CREATE TABLE sales.old_orders (id int);
INSERT INTO sales.old_orders VALUES (1);
CREATE EXTENSION postgis;
COPY sales.old_orders (id) FROM stdin;
-- PostgreSQL database dump complete
*/ SELECT 'fine' $fn$;
  COMMENT ON TABLE sales.orders IS 'Made with
CREATE TABLE sales.orders (id int);
COPY sales.orders (id) FROM stdin;';
  GRANT USAGE ON SCHEMA sales TO reader;
  GRANT SELECT ON ALL TABLES IN SCHEMA sales TO reader;
  RESET ROLE;`

/** A fingerprint of every row and every object that matters, to compare two databases. */
export const FINGERPRINT = `
  SELECT md5(string_agg(line, chr(10) ORDER BY line)) FROM (
    SELECT 'c ' || c::text AS line FROM public.customers c
    UNION ALL SELECT 'o ' || o::text FROM sales.orders o
    UNION ALL SELECT 't ' || t::text FROM sales.totals t
    UNION ALL SELECT 'n ' || last_value::text FROM pg_sequences WHERE sequencename = 'customers_id_seq'
    UNION ALL SELECT 'f ' || sales.order_count(1)::text
    UNION ALL SELECT 'i ' || indexname FROM pg_indexes WHERE schemaname IN ('public', 'sales')
    UNION ALL SELECT 'k ' || conname FROM pg_constraint WHERE connamespace = 'sales'::regnamespace
  ) all_lines;`
