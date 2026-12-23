import { joinWords } from './format.ts'
import type { DumpOptions } from './schemas.ts'
import type { BackupContents } from './types.ts'

/**
 * Choices and defaults that the forms use. They are kept apart from the
 * schemas, so that the browser does not have to load a validator for them.
 */
export const SSL_MODES = ['prefer', 'require', 'verify-full', 'disable'] as const
export type SslMode = (typeof SSL_MODES)[number]
/** The names in the form, which the advice about errors uses too. */
export const SSL_LABELS: Record<SslMode, string> = {
  prefer: 'Encrypted if the server can',
  require: 'Always encrypted',
  'verify-full': 'Always encrypted, and check the certificate',
  disable: 'Never encrypted',
}

export const FORMATS = ['custom', 'plain'] as const
export const COMPRESSIONS = ['gzip', 'zstd', 'none'] as const

export const DEFAULT_DUMP_OPTIONS: DumpOptions = {
  format: 'custom',
  compression: 'gzip',
  contents: 'all',
  includeSchemas: [],
  excludeSchemas: [],
  excludeTableData: [],
  ownership: true,
  portable: false,
}

/** A backup without any table. It can only be added to tables that exist already. */
export const hasOnlyRows = (contents: BackupContents | null): boolean =>
  contents !== null &&
  (contents.options
    ? contents.options.contents === 'data'
    : contents.tables === 0 && (contents.rows ?? 0) > 0 && contents.extensions.length === 0)

/** Whether a backup made in one way has everything that one made in another way should have. */
export function hasAllOf(made: DumpOptions, wanted: DumpOptions): boolean {
  const areIn = (names: string[], all: string[]) => names.every((name) => all.includes(name))
  return (
    (made.contents === 'all' || made.contents === wanted.contents) &&
    (made.includeSchemas.length === 0 ||
      (wanted.includeSchemas.length > 0 && areIn(wanted.includeSchemas, made.includeSchemas))) &&
    areIn(made.excludeSchemas, wanted.excludeSchemas) &&
    areIn(made.excludeTableData, wanted.excludeTableData) &&
    (made.ownership || !wanted.ownership)
  )
}

/**
 * What somebody chose to leave out, or null when everything is in it. On a bad
 * day nobody should find out after the restore that a backup had no rows. More
 * than two names become a number, unless `all` of them are asked for.
 */
export function describeLimits(options: DumpOptions, all = false): string | null {
  const { contents, includeSchemas, excludeSchemas, excludeTableData } = options
  const the = (what: string, names: string[]) =>
    names.length > 2 && !all
      ? `${names.length} ${what}s`
      : `the ${what}${names.length > 1 ? 's' : ''} ${joinWords(names.map((name) => `“${name}”`))}`
  const limits = [
    contents === 'schema' && 'Only the structure, no rows',
    contents === 'data' && 'Only the rows, no tables',
    includeSchemas.length > 0 && `Only ${the('schema', includeSchemas)}`,
    excludeSchemas.length > 0 && `Without ${the('schema', excludeSchemas)}`,
    contents !== 'schema' &&
      excludeTableData.length > 0 &&
      `Without the rows of ${the('table', excludeTableData)}`,
  ].filter((limit) => limit !== false)
  return limits.length > 0 ? limits.join('. ') : null
}
