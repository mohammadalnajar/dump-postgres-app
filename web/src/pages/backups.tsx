import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { Download, Pin, Search } from 'lucide-react'
import { useDeferredValue } from 'react'
import { Link, useSearchParams } from 'react-router'
import { formatBytes } from '../../../shared/format.ts'
import type { Backup } from '../../../shared/types.ts'
import { address } from '../lib/api.ts'
import { lists, queries } from '../lib/queries.ts'
import { backupLimits, backupPlace, VERIFICATION } from '../lib/words.ts'
import { Ago, At } from '../ui/bits.tsx'
import { Button, ButtonLink } from '../ui/button.tsx'
import { Empty, Load, Page } from '../ui/page.tsx'
import { Select } from '../ui/select.tsx'
import { StateLabel } from '../ui/state.tsx'

export function BackupsPage() {
  const [params, setParams] = useSearchParams()
  const search = params.get('search') ?? ''
  const database = params.get('database') ?? ''
  const databases = useQuery(queries.databases)
  // Typing stays smooth, and the list follows a moment later.
  const wanted = useDeferredValue(search)
  const backups = useInfiniteQuery(lists.backups({ database, search: wanted }))
  const change = (name: string, value: string) =>
    setParams(
      (old) => {
        if (value) old.set(name, value)
        else old.delete(name)
        return old
      },
      { replace: true },
    )
  const filtered = search !== '' || database !== ''
  return (
    <Page title="Backups">
      <search className="mb-5 grid gap-3 sm:grid-cols-[1fr_16rem]">
        <div className="relative">
          <Search aria-hidden className="pointer-events-none absolute top-3 left-3 size-5 text-muted" />
          <input
            type="search"
            aria-label="Search by name, file or note"
            placeholder="Search by name, file or note"
            className="control pl-10"
            value={search}
            onChange={(event) => change('search', event.target.value)}
          />
        </div>
        <Select
          aria-label="Database"
          value={database}
          onChange={(event) => change('database', event.target.value)}
        >
          <option value="">All databases</option>
          {databases.data?.map(({ id, name }) => (
            <option key={id} value={id}>
              {name}
            </option>
          ))}
        </Select>
      </search>
      <Load query={backups}>
        {({ pages }) => {
          const items = pages.flatMap((page) => page.items)
          if (items.length === 0) {
            return filtered ? (
              <Empty
                title="Nothing found"
                action={<Button onClick={() => setParams({})}>Show all backups</Button>}
              >
                No backup matches what you are looking for.
              </Empty>
            ) : (
              <Empty
                title="No backups yet"
                action={
                  <ButtonLink to="/" look="primary">
                    Go to the overview
                  </ButtonLink>
                }
              >
                Choose a database there and press “Back up now”.
              </Empty>
            )
          }
          return (
            <>
              <BackupTable backups={items} />
              {backups.hasNextPage && (
                <Button
                  className="mt-4"
                  busy={backups.isFetchingNextPage}
                  onClick={() => backups.fetchNextPage()}
                >
                  Show more
                </Button>
              )}
            </>
          )
        }}
      </Load>
    </Page>
  )
}

/** A table where there is room, and a list of cards on a phone. The roles keep it a table for screen readers. */
export function BackupTable({
  backups,
  hideDatabase = false,
}: {
  backups: Backup[]
  hideDatabase?: boolean
}) {
  return (
    <table className="panel block w-full text-left md:table md:table-fixed md:border-separate md:border-spacing-0">
      <thead className="sr-only md:not-sr-only md:table-header-group">
        <tr className="text-muted md:*:px-4 md:*:py-2.5 md:*:font-normal">
          <th scope="col" className="md:w-[28%]">
            Made
          </th>
          {!hideDatabase && <th scope="col">Database</th>}
          <th scope="col" className="md:w-[27%]">
            State
          </th>
          <th scope="col" className="md:w-[15%] md:text-right">
            Size
          </th>
          <th scope="col" className="md:w-19">
            <span className="sr-only">Download</span>
          </th>
        </tr>
      </thead>
      <tbody className="block divide-y divide-line md:table-row-group">
        {backups.map((backup) => (
          <BackupRow key={backup.id} backup={backup} hideDatabase={hideDatabase} />
        ))}
      </tbody>
    </table>
  )
}

function BackupRow({ backup, hideDatabase }: { backup: Backup; hideDatabase: boolean }) {
  const check = VERIFICATION[backup.verification]
  const place = backupPlace(backup)
  const limits = backupLimits(backup)
  const downloadable = backup.local || backup.offsiteAt !== null
  return (
    <tr className="relative grid grid-cols-[1fr_auto] items-center gap-x-3 px-4 py-3 hover:bg-sunken/60 md:table-row md:*:border-t md:*:border-line md:*:px-4 md:*:py-2.5">
      <td className="order-1 min-w-0">
        <Link
          to={`/backups/${backup.id}`}
          className="rounded font-semibold no-underline after:absolute after:inset-0 hover:underline"
        >
          <At at={backup.createdAt} style="list" />
        </Link>
        <span className="flex items-center gap-1.5 text-muted">
          <Ago at={backup.createdAt} />
          {backup.pinned && (
            <span className="inline-flex items-center gap-1">
              · <Pin aria-hidden className="size-4" /> Kept
            </span>
          )}
        </span>
        {limits && <span className="block">{limits}</span>}
        {backup.note && <span className="line-clamp-2 max-w-[40ch]">{backup.note}</span>}
      </td>
      {!hideDatabase && <td className="order-3 col-span-2 min-w-0">{backup.databaseName}</td>}
      <td className="order-4">
        <StateLabel state={check.state}>{check.label}</StateLabel>
        {/* On a phone the usual place is left out, so that the unusual ones stand out. */}
        <span
          className={`block ${place.state === 'bad' ? 'font-semibold text-bad' : 'text-muted'} ${backup.local && !backup.offsiteAt ? 'max-md:sr-only' : ''}`}
        >
          {place.label}
        </span>
      </td>
      <td className="order-5 text-right whitespace-nowrap tabular-nums">{formatBytes(backup.sizeBytes)}</td>
      <td className="order-2 text-right">
        {downloadable && (
          <a
            href={address(`/backups/${backup.id}/download`)}
            download
            aria-label={`Download the backup of ${backup.databaseName}, ${new Date(backup.createdAt).toLocaleString('en-GB')}`}
            title="Download"
            className="relative inline-flex size-11 items-center justify-center rounded-lg text-muted hover:bg-sunken hover:text-ink"
          >
            <Download aria-hidden className="size-5" />
          </a>
        )}
      </td>
    </tr>
  )
}
