import { joinWords, plural } from '../../shared/format.ts'

export interface RestoreErrors {
  /** Real problems with the backup. */
  problems: string[]
  /** Refused because only an administrator may do it. */
  denied: string[]
  /** What was skipped, in sentences for people. */
  notes: string[]
}

const ADMIN_ONLY =
  /superuser|^permission denied to (create|alter|set)|^permission denied for language|^must be (able to SET ROLE|member of role)/i

/**
 * Sorts the errors of a restore that carried on after each one. A backup of one
 * database refers to things that live outside it, such as users. Those errors
 * say nothing about the backup, so they become notes.
 */
export function readErrors(lines: string[], partial: boolean): RestoreErrors {
  const problems: string[] = []
  const denied: string[] = []
  const outside: string[] = []
  const roles = new Set<string>()
  const tablespaces = new Set<string>()
  let aboutRoles = 0
  for (const line of lines) {
    // "ERROR:" comes from the server; "psql: error:" at the start comes from the program itself.
    const text = (/ERROR: +(.*)$/.exec(line) ?? /^(?:psql|pg_restore)\S*: error: +(.*)$/.exec(line))?.[1]
    if (!text) continue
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
      // An administrator created these before the restore.
    } else if (ADMIN_ONLY.test(text)) {
      denied.push(text.slice(0, 300))
    } else if (partial && text.endsWith(' does not exist')) {
      outside.push(text)
    } else {
      problems.push(text.slice(0, 300))
    }
  }

  const notes: string[] = []
  if (outside.length > 0) {
    notes.push(
      `Skipped ${plural(outside.length, 'statement')} with a reference to something outside the chosen schemas (${outside[0]}).`,
    )
  }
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
  return { problems, denied, notes }
}
