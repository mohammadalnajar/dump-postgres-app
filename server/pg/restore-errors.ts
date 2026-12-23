import { joinWords, plural } from '../../shared/format.ts'
import type { RowCount } from './probe.ts'
import type { ScanResult } from './sql-scanner.ts'

/**
 * "psql:<stdin>:12: ERROR:  42P01: relation "x" does not exist", as psql writes
 * it with VERBOSITY=verbose. The server chooses the language, so the first word
 * can be "FEHLER" as well. The code is the same everywhere.
 */
const FROM_SERVER = /^psql:<stdin>:\d+: ([^:]+): {2}([0-9A-Z]{5}): (.*)$/
const NOT_AN_ERROR = /^(?:WARNING|NOTICE|INFO|LOG|DEBUG)$/
/** What the programs say themselves. That is always in English. */
const FROM_PROGRAM = /^(?:psql|pg_restore)(?::<stdin>:\d+)?: error: +(.*)$/

/** The error in a line that psql or pg_restore wrote, or null when it is about something else. */
export function errorIn(line: string): string | null {
  const [, kind, code = '', text] = FROM_SERVER.exec(line) ?? []
  if (kind !== undefined && text !== undefined) {
    // Codes that begin with 00, 01 or 02 are messages and warnings, in every language.
    return NOT_AN_ERROR.test(kind) || /^0[0-2]/.test(code) ? null : text
  }
  return FROM_PROGRAM.exec(line)?.[1]?.replace(/^.*?\bERROR: +/, '') ?? null
}

export interface RestoreErrors {
  /** Real problems with the backup. */
  problems: string[]
  /** Refused because only an administrator may do it. */
  denied: string[]
  /** What was left out and may be missed, in sentences for people. */
  warnings: string[]
  /** What was left out because it belongs to another server, in sentences for people. */
  notes: string[]
}

const ADMIN_ONLY =
  /superuser|^permission denied to (create|alter|set)|^permission denied for language|^must be (able to SET ROLE|member of role)/i
/** "relation … does not exist", and also "operator does not exist: …" and "operator class … does not exist for …". */
const NOT_THERE = /\bdoes not exist(?:$|:| for access method)/

/**
 * Sorts the errors of a restore that carried on after each one. A backup of one
 * database refers to things that live outside it, such as users. Those errors
 * say nothing about the backup, so they become notes.
 *
 * The test restore and the real one both use this. What passes the test must
 * also restore when it counts.
 */
export function readErrors(errors: string[], partial: boolean): RestoreErrors {
  const problems: string[] = []
  const denied: string[] = []
  const outside: string[] = []
  const roles = new Set<string>()
  const tablespaces = new Set<string>()
  let aboutRoles = 0
  for (const text of errors) {
    const role = /^role "([^"]*)" does not exist/.exec(text)?.[1]
    const tablespace = /^(?:invalid value for parameter "default_tablespace": |tablespace )"([^"]*)"/.exec(
      text,
    )?.[1]
    if (role !== undefined) {
      roles.add(role)
      aboutRoles++
    } else if (tablespace !== undefined) {
      tablespaces.add(tablespace)
    } else if (/^(extension|schema) "[^"]*" already exists|^must be owner of (extension|schema)/.test(text)) {
      // These were created before the restore.
    } else if (ADMIN_ONLY.test(text)) {
      denied.push(text.slice(0, 300))
    } else if (partial && NOT_THERE.test(text)) {
      outside.push(text.slice(0, 300))
    } else {
      problems.push(text.slice(0, 300))
    }
  }

  const warnings: string[] = []
  if (outside.length > 0) {
    warnings.push(
      `Skipped ${plural(outside.length, 'statement')} about things that are not in this backup (${outside[0]}).`,
    )
  }
  if (denied.length > 0) {
    warnings.push(
      `Skipped ${plural(denied.length, 'statement')} that only an administrator may run (${denied[0]}).`,
    )
  }
  const notes: string[] = []
  if (roles.size > 0) {
    notes.push(
      `Skipped ${plural(aboutRoles, 'statement')} about the ${roles.size === 1 ? 'user' : 'users'} ${joinWords([...roles])}. Users are not part of a backup, so create them first if you need the same access rights.`,
    )
  }
  if (tablespaces.size > 0) {
    notes.push(
      `The tablespace ${joinWords([...tablespaces])} does not exist here, so the default one was used.`,
    )
  }
  return { problems, denied, warnings, notes }
}

/** What is in the backup and did not arrive in the database, or null when everything did. */
export function missingContents(scan: ScanResult, counted: RowCount): string | null {
  const rowsDiffer = scan.ownRows !== null && counted.rows !== null && counted.rows !== scan.ownRows
  if (counted.tables === scan.tables && !rowsDiffer) return null
  const inFile = `${plural(scan.tables, 'table')} and ${scan.ownRows === null ? 'their rows' : plural(scan.ownRows, 'row')}`
  const arrived = `${plural(counted.tables, 'table')}${counted.rows === null ? '' : ` and ${plural(counted.rows, 'row')}`}`
  return `The backup has ${inFile}, but ${arrived} arrived.`
}
