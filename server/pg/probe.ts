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
  /** Whether its messages can be read by this app. An administrator can ask for English ones. */
  speaksEnglish: boolean
  isSuperuser: boolean
}

const PROBE_SQL = `
SELECT json_build_object(
  'version', split_part(current_setting('server_version'), ' ', 1),
  'number', current_setting('server_version_num')::int,
  'sizeBytes', pg_database_size(d.oid),
  'encoding', pg_encoding_to_char(d.encoding),
  'encrypted', EXISTS (SELECT 1 FROM pg_stat_ssl WHERE pid = pg_backend_pid() AND ssl),
  'canCreateDatabase', (SELECT rolcreatedb OR rolsuper FROM pg_roles WHERE rolname = current_user),
  'speaksEnglish', current_setting('lc_messages') ~* '^(C$|C\\.|POSIX|en)',
  'isSuperuser', (SELECT rolsuper FROM pg_roles WHERE rolname = current_user)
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

export interface RowCount {
  tables: number
  /** Null when this user may not see all of them. */
  rows: number | null
}

/** Really reads every row, which also shows that the tables can be read. */
const COUNT_SQL = `
CREATE FUNCTION pg_temp.count_rows(OUT tables bigint, OUT total bigint) LANGUAGE plpgsql AS $$
DECLARE
  entry record;
  found bigint;
BEGIN
  tables := 0;
  total := 0;
  FOR entry IN
    SELECT c.oid::regclass AS name,
      has_schema_privilege(n.oid, 'USAGE') AND has_table_privilege(c.oid, 'SELECT')
        AND NOT row_security_active(c.oid) AS readable
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('r', 'p') AND ${USER_OBJECT}
  LOOP
    found := NULL;
    IF entry.readable THEN
      EXECUTE format('SELECT count(*) FROM ONLY %s', entry.name) INTO found;
    END IF;
    tables := tables + 1;
    total := total + found;
  END LOOP;
END $$;
SELECT json_build_object('tables', tables, 'rows', total) FROM pg_temp.count_rows();`

export async function countRows(tools: PgTools, env: PgEnv, signal?: AbortSignal): Promise<RowCount> {
  return JSON.parse(await runSql(tools, env, COUNT_SQL, { signal, timeoutMs: 6 * 3_600_000 }))
}

/**
 * Which schemas have something that is built on an extension: the type of a
 * column, a default value, an index. It starts from the extensions, because they
 * are small. Asking every table what it needs takes minutes in a large database.
 */
const EXTENSIONS_IN_USE_SQL = `
WITH members AS (
  SELECT m.classid, m.objid, e.extname
  FROM pg_extension e JOIN pg_depend m
    ON m.refclassid = 'pg_extension'::regclass AND m.refobjid = e.oid AND m.deptype = 'e'
  WHERE e.extname <> 'plpgsql'
), parts AS (
  SELECT classid, objid, extname FROM members
  UNION ALL
  -- An array of such a type is not a member itself.
  SELECT m.classid, t.typarray, m.extname
  FROM members m JOIN pg_type t ON t.oid = m.objid
  WHERE m.classid = 'pg_type'::regclass AND t.typarray <> 0
), users AS (
  SELECT DISTINCT d.classid, d.objid, p.extname
  FROM parts p JOIN pg_depend d ON d.refclassid = p.classid AND d.refobjid = p.objid AND d.deptype = 'n'
  WHERE NOT EXISTS (SELECT 1 FROM members m WHERE m.classid = d.classid AND m.objid = d.objid)
)
SELECT coalesce(json_agg(found), '[]') FROM (
  SELECT DISTINCT n.nspname AS schema, u.extname AS extension
  FROM users u
  JOIN LATERAL (
    SELECT relnamespace AS schema FROM pg_class WHERE u.classid = 'pg_class'::regclass AND oid = u.objid
    UNION ALL SELECT typnamespace FROM pg_type WHERE u.classid = 'pg_type'::regclass AND oid = u.objid
    UNION ALL SELECT pronamespace FROM pg_proc WHERE u.classid = 'pg_proc'::regclass AND oid = u.objid
    UNION ALL SELECT connamespace FROM pg_constraint WHERE u.classid = 'pg_constraint'::regclass AND oid = u.objid
    UNION ALL SELECT cfgnamespace FROM pg_ts_config WHERE u.classid = 'pg_ts_config'::regclass AND oid = u.objid
    UNION ALL SELECT dictnamespace FROM pg_ts_dict WHERE u.classid = 'pg_ts_dict'::regclass AND oid = u.objid
    UNION ALL SELECT c.relnamespace FROM pg_class c WHERE c.oid = CASE u.classid
      WHEN 'pg_attrdef'::regclass THEN (SELECT adrelid FROM pg_attrdef WHERE oid = u.objid)
      WHEN 'pg_rewrite'::regclass THEN (SELECT ev_class FROM pg_rewrite WHERE oid = u.objid)
      WHEN 'pg_trigger'::regclass THEN (SELECT tgrelid FROM pg_trigger WHERE oid = u.objid)
      WHEN 'pg_policy'::regclass THEN (SELECT polrelid FROM pg_policy WHERE oid = u.objid)
    END
  ) o ON true
  JOIN pg_namespace n ON n.oid = o.schema
) found;`

/** The extensions that these schemas cannot do without. */
export async function extensionsFor(
  tools: PgTools,
  env: PgEnv,
  schemas: string[],
  signal?: AbortSignal,
): Promise<string[]> {
  const inUse: { schema: string; extension: string }[] = JSON.parse(
    await runSql(tools, env, EXTENSIONS_IN_USE_SQL, { signal }),
  )
  const needed = inUse.filter(({ schema }) => schemas.includes(schema)).map(({ extension }) => extension)
  return [...new Set(needed)].sort()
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
