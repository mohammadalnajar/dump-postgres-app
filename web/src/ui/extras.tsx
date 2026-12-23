import { useQuery } from '@tanstack/react-query'
import { Link } from 'react-router'
import { queries } from '../lib/queries.ts'
import { CheckField } from './form.tsx'

/** The two checks that make a backup trustworthy. Each says why it cannot be used, and what to do about it. */
export function ExtraSafety({
  testRestore,
  offsite,
  onlyRows,
  onChange,
}: {
  testRestore: boolean
  offsite: boolean
  /** Without tables there is nothing to restore the rows into. */
  onlyRows: boolean
  onChange: (changes: { testRestore?: boolean; offsite?: boolean }) => void
}) {
  const system = useQuery(queries.system)
  const saved = useQuery(queries.settings)
  const canTest = (system.data?.testRestore.available ?? true) && !onlyRows
  const canCopy = saved.data?.offsite.enabled ?? false
  return (
    <fieldset className="grid gap-4">
      <legend className="mb-2 font-semibold">Extra safety</legend>
      <CheckField
        label="Restore it as a test"
        disabled={!canTest}
        checked={testRestore && canTest}
        onChange={(checked) => onChange({ testRestore: checked })}
        hint={
          canTest
            ? 'Restores every backup into a temporary database on this server and counts the rows. Only then do you know that it works. Needs free disk space and some time.'
            : onlyRows
              ? 'Not possible for a backup with only the rows, because it has no tables to put them in.'
              : system.data?.testRestore.reason
        }
      />
      <CheckField
        label="Keep a copy off-site"
        disabled={!canCopy}
        checked={offsite && canCopy}
        onChange={(checked) => onChange({ offsite: checked })}
        hint={
          canCopy ? (
            `Copies it to ${saved.data?.offsite.bucket}, so it survives when this server is lost.`
          ) : (
            <>
              First connect a storage service under{' '}
              <Link to="/settings/offsite" className="link">
                Settings, Off-site copies
              </Link>
              .
            </>
          )
        }
      />
    </fieldset>
  )
}
