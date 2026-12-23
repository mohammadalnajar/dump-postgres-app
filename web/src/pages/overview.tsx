import { useQuery } from '@tanstack/react-query'
import { CalendarClock, ChevronRight, DatabaseBackup, Plus } from 'lucide-react'
import { useState } from 'react'
import { Link } from 'react-router'
import { formatBytes, joinWords, plural } from '../../../shared/format.ts'
import type { Database, ImportReport, Overview } from '../../../shared/types.ts'
import { api } from '../lib/api.ts'
import { queries, queryClient } from '../lib/queries.ts'
import { HEALTH } from '../lib/words.ts'
import { Ago } from '../ui/bits.tsx'
import { Button, ButtonLink } from '../ui/button.tsx'
import { Load, Page, Section } from '../ui/page.tsx'
import { LiveRun, RunLine } from '../ui/run.tsx'
import { Notice, StateLabel } from '../ui/state.tsx'
import { Tape, TapeKey } from '../ui/tape.tsx'
import { BackupNowDialog } from './backup-now.tsx'
import { FirstDatabase } from './database-form.tsx'

export function OverviewPage() {
  const overview = useQuery(queries.overview)
  return <Load query={overview}>{(data) => <Content data={data} />}</Load>
}

function Content({ data }: { data: Overview }) {
  const { databases, active, recent } = data
  if (databases.length === 0) {
    return (
      <FirstDatabase>
        <Problems problems={data.problems} />
      </FirstDatabase>
    )
  }
  return (
    <Page
      title="Overview"
      heading={headline(databases)}
      lead={<Timing databases={databases} />}
      actions={
        <ButtonLink to="/databases/new" icon={Plus}>
          Add database
        </ButtonLink>
      }
    >
      <Problems problems={data.problems} />
      {data.imported && <Imported report={data.imported} />}
      {active.length > 0 && (
        <Section title="Running now">
          <div className="grid gap-3">
            {active.map((run) => (
              <LiveRun key={run.id} run={run} />
            ))}
          </div>
        </Section>
      )}
      <Section title="Databases">
        <ul className="panel divide-y divide-line">
          {sortByHealth(databases).map((database) => (
            <DatabaseLine key={database.id} database={database} />
          ))}
        </ul>
        <div className="mt-3 px-1">
          <TapeKey days={databases.flatMap((database) => database.days)} />
        </div>
      </Section>
      <div className="mt-8 grid gap-x-10 gap-y-8 xl:grid-cols-[1fr_19rem]">
        <Section
          title="Recent activity"
          action={
            <Link to="/activity" className="link rounded py-1 text-muted">
              All activity
            </Link>
          }
        >
          <ul className="panel divide-y divide-line">
            {recent.length === 0 && <li className="p-4 text-muted">Nothing has happened yet.</li>}
            {recent.map((run) => (
              <RunLine key={run.id} run={run} />
            ))}
          </ul>
        </Section>
        <div className="grid content-start gap-x-6 gap-y-8 md:grid-cols-2 xl:grid-cols-1 [&>section]:mt-0">
          <Safer setUp={data.setUp} />
          <Storage data={data} />
        </div>
      </div>
    </Page>
  )
}

/** The answer to the only question that matters, as the title of the page. */
function headline(databases: Database[]): string {
  const of = (...states: string[]) => databases.filter(({ health }) => states.includes(health.state))
  const failing = of('failing')
  const unprotected = of('unprotected')
  const attention = of('attention')
  const unsafe = failing.length + unprotected.length
  if (unsafe > 1) return `${unsafe} of ${databases.length} databases are not safe`
  if (failing[0]) return `The backups of ${failing[0].name} are failing`
  if (unprotected[0]) return `${unprotected[0].name} is not backed up`
  if (attention.length > 1) return `${attention.length} databases need attention`
  if (attention[0]) return `${attention[0].name} needs attention`
  if (databases.length === 1) return `${databases[0]!.name} is protected`
  return databases.length === 2
    ? 'Both databases are protected'
    : `All ${databases.length} databases are protected`
}

function Timing({ databases }: { databases: Database[] }) {
  const last = Math.max(0, ...databases.map((database) => database.lastBackup?.createdAt ?? 0))
  const next = Math.min(...databases.map((database) => database.nextRunAt ?? Number.POSITIVE_INFINITY))
  return (
    <p>
      {last > 0 ? (
        <>
          The last backup was made <Ago at={last} />.
        </>
      ) : (
        'No backup has been made yet.'
      )}{' '}
      {Number.isFinite(next) ? (
        <>
          The next one starts <Ago at={next} />.
        </>
      ) : (
        'No new one is planned.'
      )}
    </p>
  )
}

const ORDER = ['failing', 'unprotected', 'attention', 'protected']
const sortByHealth = (databases: Database[]) =>
  databases.toSorted(
    (a, b) => ORDER.indexOf(a.health.state) - ORDER.indexOf(b.health.state) || a.name.localeCompare(b.name),
  )

function DatabaseLine({ database }: { database: Database }) {
  const [backingUp, setBackingUp] = useState(false)
  const { health, lastBackup, nextRunAt } = database
  const { label, state } = HEALTH[health.state]
  const place =
    'justify-self-start whitespace-nowrap md:col-start-2 md:row-start-1 md:self-start xl:col-start-3 xl:self-center xl:justify-self-stretch'
  return (
    <li className="grid gap-x-6 gap-y-3 p-4 sm:p-5 md:grid-cols-[minmax(0,1fr)_auto] xl:grid-cols-[minmax(0,1fr)_22rem_11rem] xl:items-center">
      <div className="min-w-0">
        <h3 className="text-lg/7 break-words">
          <Link to={`/databases/${database.id}`} className="rounded no-underline hover:underline">
            {database.name}
          </Link>
        </h3>
        <p>
          <StateLabel state={state}>{label}</StateLabel>
        </p>
        {health.state !== 'protected' && <p className="mt-0.5 break-words text-muted">{health.reason}</p>}
      </div>
      <div className="min-w-0 md:col-span-2 xl:col-span-1">
        <Tape days={database.days} />
        <p className="mt-1.5 text-sm text-muted">
          {lastBackup ? (
            <>
              Last backup <Ago at={lastBackup.createdAt} />, {formatBytes(lastBackup.sizeBytes)}
            </>
          ) : (
            'No backup yet'
          )}
          {nextRunAt && (
            <>
              {' · '}Next <Ago at={nextRunAt} />
            </>
          )}
        </p>
      </div>
      {database.scheduleCount === 0 ? (
        <ButtonLink
          to={`/databases/${database.id}/schedules/new`}
          icon={CalendarClock}
          className={place}
          aria-label={`Plan backups of ${database.name}`}
        >
          Plan backups
        </ButtonLink>
      ) : (
        <Button
          icon={DatabaseBackup}
          className={place}
          aria-label={`Back up ${database.name} now`}
          onClick={() => setBackingUp(true)}
        >
          Back up now
        </Button>
      )}
      {backingUp && <BackupNowDialog database={database} onClose={() => setBackingUp(false)} />}
    </li>
  )
}

function Problems({ problems }: { problems: string[] }) {
  if (problems.length === 0) return null
  return (
    <div className="mb-8 grid gap-3">
      {problems.map((problem) => (
        <Notice key={problem} state="bad">
          <p>{problem}</p>
        </Notice>
      ))}
    </div>
  )
}

/** What came over from version 1. Stays until somebody has read it. */
function Imported({ report }: { report: ImportReport }) {
  const taken = joinWords(
    [
      report.databases > 0 && plural(report.databases, 'database'),
      report.schedules > 0 && plural(report.schedules, 'schedule'),
      report.backups > 0 && plural(report.backups, 'backup'),
    ].filter((part) => part !== false),
  )
  const close = async () => {
    await api('DELETE', '/overview/imported')
    await queryClient.invalidateQueries(queries.overview)
  }
  return (
    <div className="mb-8">
      <Notice
        state={report.notes.length > 0 ? 'warn' : 'good'}
        title={`Taken over from version 1: ${taken || 'nothing'}`}
        action={<Button onClick={close}>I have read this</Button>}
      >
        {report.notes.length > 0 ? (
          <ul className="mt-1 list-disc space-y-1 pl-5">
            {report.notes.map((note) => (
              <li key={note}>{note}</li>
            ))}
          </ul>
        ) : (
          <p>Everything came over. The old files are still there, unchanged.</p>
        )}
      </Notice>
    </div>
  )
}

const STEPS: { key: keyof Overview['setUp']; to: string; label: string; why: string }[] = [
  {
    key: 'notifications',
    to: '/settings/notifications',
    label: 'Get a message when a backup fails',
    why: 'By e-mail, Slack, Discord or webhook.',
  },
  {
    key: 'offsite',
    to: '/settings/offsite',
    label: 'Keep a copy somewhere else',
    why: 'A backup on the same server is lost with that server.',
  },
  {
    key: 'encryption',
    to: '/settings/encryption',
    label: 'Encrypt new backups',
    why: 'A stolen file is then useless.',
  },
  {
    key: 'twoFactor',
    to: '/settings/account',
    label: 'Switch on two-factor sign-in',
    why: 'A leaked password alone is then not enough.',
  },
]

function Safer({ setUp }: { setUp: Overview['setUp'] }) {
  const open = STEPS.filter((step) => !setUp[step.key])
  if (open.length === 0) return null
  return (
    <Section title="Make it safer">
      <ul className="panel divide-y divide-line">
        {open.map((step) => (
          <li key={step.key}>
            <Link to={step.to} className="flex items-center gap-3 px-4 py-3 no-underline hover:bg-sunken/60">
              <span className="min-w-0 flex-1">
                <span className="block font-semibold">{step.label}</span>
                <span className="block text-muted">{step.why}</span>
              </span>
              <ChevronRight aria-hidden className="size-5 shrink-0 text-muted" />
            </Link>
          </li>
        ))}
      </ul>
    </Section>
  )
}

/** How full the disk is. Neutral until it is a problem, because size is not a state. */
function Storage({ data: { backupBytes, backupCount, disk } }: { data: Overview }) {
  return (
    <Section title="Storage">
      <div className="panel p-4">
        <p>
          <span className="text-2xl/8 font-semibold">{formatBytes(backupBytes)}</span>{' '}
          <span className="text-muted">in {plural(backupCount, 'backup')}</span>
        </p>
        {disk && (
          <>
            <div aria-hidden className="mt-3 flex h-2 gap-0.5 overflow-hidden rounded-full">
              <span className="bg-ink" style={{ width: share(backupBytes, disk.total) }} />
              <span
                className="bg-edge"
                style={{ width: share(disk.total - disk.free - backupBytes, disk.total) }}
              />
              <span className="flex-1 bg-sunken" />
            </div>
            <ul className="mt-3 grid gap-1 text-muted">
              <Part className="bg-ink" label="Backups" bytes={backupBytes} />
              <Part className="bg-edge" label="Other files" bytes={disk.total - disk.free - backupBytes} />
              <Part className="bg-sunken ring-1 ring-edge ring-inset" label="Free" bytes={disk.free} />
            </ul>
          </>
        )}
      </div>
    </Section>
  )
}

const share = (part: number, total: number) =>
  `${total > 0 ? Math.min(100, Math.max(0, (part / total) * 100)) : 0}%`

function Part({ className, label, bytes }: { className: string; label: string; bytes: number }) {
  return (
    <li className="flex items-center gap-2">
      <span aria-hidden className={`size-3 rounded-sm ${className}`} />
      <span className="flex-1">{label}</span>
      <span className="tabular-nums">{formatBytes(Math.max(0, bytes))}</span>
    </li>
  )
}
