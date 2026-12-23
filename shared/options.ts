import type { DumpOptions } from './schemas.ts'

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
