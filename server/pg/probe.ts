import type { Inspection, TableInfo } from '../../shared/types.ts'
import type { PgEnv } from './connection.ts'
import { runPg } from './process.ts'
import type { PgTools, Toolbox } from './tools.ts'

/** Runs SQL through psql, so a successful test uses exactly the connection a backup will use. */
export async function runSql(
  tools: PgTools,
  env: PgEnv,
  sql: string,
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<string> {
  const timeout = AbortSignal.timeout(options.timeoutMs ?? 60_000)
  const { stdout } = await runPg({
    tools,
    program: 'psql',
    args: [
      '--no-psqlrc',
      '--no-align',
      '--tuples-only',
      '--quiet',
      '--no-password',
      '--set=ON_ERROR_STOP=1',
      '--file=-',
    ],
    env,
    // A database can redefine functions in its own schemas. Only the built-in ones may be called.
    input: `SET search_path = pg_catalog;\n${sql}\n`,
    signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
  })
  return stdout.trim()
}

export interface Probe {
  version: string
  major: number
  sizeBytes: number
  encoding: string
  encrypted: boolean
  canCreateDatabase: boolean
}

const PROBE_SQL = `
SELECT json_build_object(
  'version', split_part(current_setting('server_version'), ' ', 1),
  'number', current_setting('server_version_num')::int,
  'sizeBytes', pg_database_size(d.oid),
  'encoding', pg_encoding_to_char(d.encoding),
  'encrypted', EXISTS (SELECT 1 FROM pg_stat_ssl WHERE pid = pg_backend_pid() AND ssl),
  'canCreateDatabase', (SELECT rolcreatedb OR rolsuper FROM pg_roles WHERE rolname = current_user)
) FROM pg_database d WHERE d.datname = current_database();`

export async function probe(toolbox: Toolbox, env: PgEnv, signal?: AbortSignal): Promise<Probe> {
  const answer = JSON.parse(await runSql(toolbox.newest, env, PROBE_SQL, { signal, timeoutMs: 30_000 }))
  return { ...answer, major: majorFromNumber(answer.number) }
}

// 90624 is 9.6.24, 160004 is 16.4.
const majorFromNumber = (value: number) => Math.floor(value / 10_000)

const USER_OBJECT = `
  n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema'
  AND NOT EXISTS (
    SELECT 1 FROM pg_depend x WHERE x.classid = 'pg_class'::regclass AND x.objid = c.oid AND x.deptype = 'e'
  )`

/**
 * Sizes come from the statistics (relpages), not from pg_table_size(): that
 * function waits for locks and would hang on a table that is being migrated.
 */
const TABLES_SQL = `
SELECT coalesce(json_agg(t), '[]') FROM (
  SELECT n.nspname AS schema, c.relname AS name,
    (greatest(c.relpages, 0)::bigint + greatest(coalesce(s.relpages, 0), 0)) * current_setting('block_size')::bigint AS bytes,
    greatest(c.reltuples, 0)::bigint AS rows
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace LEFT JOIN pg_class s ON s.oid = c.reltoastrelid
  WHERE c.relkind = 'r' AND ${USER_OBJECT}
  ORDER BY 3 DESC, 1, 2 LIMIT 20000
) t;`

export async function listTables(tools: PgTools, env: PgEnv, signal?: AbortSignal): Promise<TableInfo[]> {
  return JSON.parse(await runSql(tools, env, TABLES_SQL, { signal }))
}

const ACCESS_SQL = `
SELECT json_build_object(
  'schemas', (
    SELECT coalesce(json_agg(nspname ORDER BY nspname), '[]') FROM pg_namespace
    WHERE nspname NOT LIKE 'pg\\_%' AND nspname <> 'information_schema'
  ),
  'extensions', (SELECT coalesce(json_agg(extname ORDER BY extname), '[]') FROM pg_extension WHERE extname <> 'plpgsql'),
  'unreadable', (
    SELECT coalesce(json_agg(name), '[]') FROM (
      SELECT format('%s.%s', n.nspname, c.relname) AS name
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p', 'm', 'S') AND ${USER_OBJECT}
        AND NOT (has_schema_privilege(n.oid, 'USAGE') AND has_table_privilege(c.oid, 'SELECT'))
      ORDER BY 1
    ) u
  ),
  'hiddenRows', (
    SELECT coalesce(json_agg(name), '[]') FROM (
      SELECT format('%s.%s', n.nspname, c.relname) AS name
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p') AND c.relrowsecurity AND ${USER_OBJECT}
        AND NOT (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user)
        AND (c.relforcerowsecurity OR NOT pg_has_role(c.relowner, 'USAGE'))
      ORDER BY 1
    ) r
  )
);`

/** Everything the connection page shows, including what would make a backup fail. */
export async function inspect(
  toolbox: Toolbox,
  env: PgEnv,
  username: string,
  signal?: AbortSignal,
): Promise<Inspection> {
  const basics = await probe(toolbox, env, signal)
  const [tables, accessText] = await Promise.all([
    listTables(toolbox.newest, env, signal),
    runSql(toolbox.newest, env, ACCESS_SQL, { signal }),
  ])
  const access = JSON.parse(accessText) as {
    schemas: string[]
    extensions: string[]
    unreadable: string[]
    hiddenRows: string[]
  }

  const warnings: string[] = []
  const user = quote(username)
  if (access.unreadable.length > 0) {
    warnings.push(
      `This user may not read ${names(access.unreadable)}, so a full backup will fail. To fix it, run as an administrator: GRANT pg_read_all_data TO ${user};`,
    )
  }
  if (access.hiddenRows.length > 0) {
    warnings.push(
      `Row-level security hides rows of ${names(access.hiddenRows)} from this user, so a full backup will fail. To fix it, run as an administrator: ALTER ROLE ${user} BYPASSRLS;`,
    )
  }

  let toolVersion: string | null = null
  try {
    toolVersion = toolbox.forServer(basics.major).version
  } catch (error) {
    warnings.push((error as Error).message)
  }

  return {
    serverVersion: basics.version,
    serverMajor: basics.major,
    sizeBytes: basics.sizeBytes,
    encoding: basics.encoding,
    encrypted: basics.encrypted,
    canReadAll: access.unreadable.length === 0 && access.hiddenRows.length === 0,
    canCreateDatabase: basics.canCreateDatabase,
    schemas: access.schemas,
    extensions: access.extensions,
    tables: tables.slice(0, 2000),
    toolVersion,
    warnings,
  }
}

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`

function names(list: string[]): string {
  const shown = list.slice(0, 3).join(', ')
  return list.length > 3 ? `${shown} and ${list.length - 3} more` : shown
}
