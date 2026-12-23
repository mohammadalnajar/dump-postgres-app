import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { Link, useSearchParams } from 'react-router'
import type { AuditEntry } from '../../../shared/types.ts'
import { lists, queries } from '../lib/queries.ts'
import { AUDIT } from '../lib/words.ts'
import { At } from '../ui/bits.tsx'
import { Button } from '../ui/button.tsx'
import { Empty, Load, Page } from '../ui/page.tsx'
import { RunLine } from '../ui/run.tsx'
import { Select } from '../ui/select.tsx'

const VIEWS = [
  { value: '', label: 'All' },
  { value: 'problems', label: 'Problems' },
  { value: 'changes', label: 'Who did what' },
]

export function ActivityPage() {
  const [params, setParams] = useSearchParams()
  const view = params.get('view') ?? ''
  const database = params.get('database') ?? ''
  const databases = useQuery(queries.databases)
  return (
    <Page title="Activity">
      <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
        <nav aria-label="Show" className="flex flex-wrap gap-1 rounded-xl bg-sunken p-1">
          {VIEWS.map(({ value, label }) => (
            <Link
              key={value}
              to={value ? `?view=${value}` : '?'}
              replace
              aria-current={view === value ? 'page' : undefined}
              className="inline-flex min-h-11 items-center rounded-lg px-4 whitespace-nowrap text-muted no-underline hover:text-ink aria-[current=page]:bg-surface aria-[current=page]:ring-1 aria-[current=page]:ring-edge aria-[current=page]:font-semibold aria-[current=page]:text-ink"
            >
              {label}
            </Link>
          ))}
        </nav>
        {view !== 'changes' && (databases.data?.length ?? 0) > 1 && (
          <Select
            aria-label="Database"
            className="w-full sm:w-64"
            value={database}
            onChange={(event) =>
              setParams(
                (old) => {
                  if (event.target.value) old.set('database', event.target.value)
                  else old.delete('database')
                  return old
                },
                { replace: true },
              )
            }
          >
            <option value="">All databases</option>
            {databases.data?.map(({ id, name }) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </Select>
        )}
      </div>
      {view === 'changes' ? <Changes /> : <Runs database={database} problems={view === 'problems'} />}
    </Page>
  )
}

function Runs({ database, problems }: { database: string; problems: boolean }) {
  const runs = useInfiniteQuery(lists.runs({ database, status: problems ? 'problem' : undefined }))
  return (
    <Load query={runs}>
      {({ pages }) => {
        const items = pages.flatMap((page) => page.items)
        if (items.length === 0) {
          return problems ? (
            <Empty title="No problems">Every backup, check and restore in this list went well.</Empty>
          ) : (
            <Empty title="Nothing has happened yet">Backups, checks and restores appear here.</Empty>
          )
        }
        return (
          <>
            <ul className="panel divide-y divide-line">
              {items.map((run) => (
                <RunLine key={run.id} run={run} />
              ))}
            </ul>
            {runs.hasNextPage && (
              <Button className="mt-4" busy={runs.isFetchingNextPage} onClick={() => runs.fetchNextPage()}>
                Show more
              </Button>
            )}
          </>
        )
      }}
    </Load>
  )
}

/** Every change and every sign-in, for when somebody asks what happened. */
function Changes() {
  const audit = useInfiniteQuery({ ...lists.audit(), staleTime: 0 })
  return (
    <Load query={audit}>
      {({ pages }) => (
        <>
          <ul className="panel divide-y divide-line">
            {pages
              .flatMap((page) => page.items)
              .map((entry) => (
                <Change key={entry.id} entry={entry} />
              ))}
          </ul>
          {audit.hasNextPage && (
            <Button className="mt-4" busy={audit.isFetchingNextPage} onClick={() => audit.fetchNextPage()}>
              Show more
            </Button>
          )}
        </>
      )}
    </Load>
  )
}

function Change({ entry }: { entry: AuditEntry }) {
  const about = [entry.target, entry.detail].filter(Boolean).join(', ')
  return (
    <li className="flex flex-wrap items-baseline justify-between gap-x-6 px-4 py-3">
      <div className="min-w-0 flex-1 basis-72">
        <p className="font-semibold">{AUDIT[entry.action] ?? entry.action}</p>
        {about && <p className="break-words">{about}</p>}
      </div>
      <p className="text-muted sm:text-right">
        <At at={entry.at} />
        <span className="block break-words">
          {entry.actor}
          {entry.ip && `, from ${entry.ip}`}
        </span>
      </p>
    </li>
  )
}
