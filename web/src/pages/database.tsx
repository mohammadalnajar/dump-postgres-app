import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { DatabaseBackup, Pencil, Play, Plus, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router'
import { describeCron } from '../../../shared/cron.ts'
import { formatBytes, joinWords, plural } from '../../../shared/format.ts'
import { describeLimits } from '../../../shared/options.ts'
import { describeRetention } from '../../../shared/retention.ts'
import type { Database, Run, Schedule } from '../../../shared/types.ts'
import { api, toApiError } from '../lib/api.ts'
import { lists, queries, queryClient } from '../lib/queries.ts'
import { settings } from '../lib/settings.ts'
import { toast } from '../lib/toast.ts'
import { HEALTH, isActive } from '../lib/words.ts'
import { Ago, Facts } from '../ui/bits.tsx'
import { Button, ButtonLink } from '../ui/button.tsx'
import { Confirm } from '../ui/dialog.tsx'
import { CheckField } from '../ui/form.tsx'
import { Empty, Load, Page, Problem, Section } from '../ui/page.tsx'
import { LiveRun } from '../ui/run.tsx'
import { StateLabel } from '../ui/state.tsx'
import { Tape, TapeKey } from '../ui/tape.tsx'
import { BackupNowDialog } from './backup-now.tsx'
import { BackupTable } from './backups.tsx'
import { InspectionResult } from './database-form.tsx'

export function DatabasePage() {
  const { id = '' } = useParams()
  const database = useQuery(queries.database(id))
  return <Load query={database}>{(data) => <Content key={data.id} database={data} />}</Load>
}

function Content({ database }: { database: Database }) {
  const [open, setOpen] = useState<'backup' | 'delete' | null>(null)
  const active = useQuery({
    ...queries.overview,
    select: (overview) => overview.active.filter((run) => run.databaseId === database.id),
  })
  const { label, state } = HEALTH[database.health.state]
  return (
    <Page
      title={database.name}
      back={{ to: '/', label: 'Overview' }}
      lead={
        <>
          <StateLabel state={state}>{label}</StateLabel>
          <p>{database.health.reason}</p>
        </>
      }
      actions={
        <Button look="primary" icon={DatabaseBackup} onClick={() => setOpen('backup')}>
          Back up now
        </Button>
      }
    >
      {active.data?.map((run) => (
        <div key={run.id} className="mb-6">
          <LiveRun run={run} />
        </div>
      ))}
      <section
        aria-label="Backups of the last 30 days"
        className="panel grid gap-x-10 gap-y-5 p-4 sm:p-5 lg:grid-cols-[1fr_17rem]"
      >
        <div>
          <Tape days={database.days} interactive />
          <div aria-hidden className="mt-1.5 flex justify-between text-sm text-muted">
            <span>30 days ago</span>
            <span>Today</span>
          </div>
          <div className="mt-3">
            <TapeKey days={database.days} />
          </div>
        </div>
        <KeyFacts database={database} />
      </section>
      <Schedules database={database} />
      <RecentBackups database={database} />
      <Connection database={database} onDelete={() => setOpen('delete')} />
      {open === 'backup' && <BackupNowDialog database={database} onClose={() => setOpen(null)} />}
      {open === 'delete' && <DeleteDatabase database={database} onClose={() => setOpen(null)} />}
    </Page>
  )
}

function KeyFacts({ database: { lastBackup, nextRunAt, backupCount, backupBytes } }: { database: Database }) {
  const facts = [
    ['Last backup', lastBackup ? <Ago key="last" at={lastBackup.createdAt} /> : 'None yet'],
    ['Next backup', nextRunAt ? <Ago key="next" at={nextRunAt} /> : 'Not planned'],
    ['Kept', backupCount > 0 ? `${backupCount}, together ${formatBytes(backupBytes)}` : 'Nothing'],
  ] as const
  return (
    <dl className="grid content-start gap-y-1.5 border-t border-line pt-4 lg:border-t-0 lg:pt-0">
      {facts.map(([name, value]) => (
        <div key={name} className="flex justify-between gap-4">
          <dt className="text-muted">{name}</dt>
          <dd className="text-right font-semibold">{value}</dd>
        </div>
      ))}
    </dl>
  )
}

function Schedules({ database }: { database: Database }) {
  const schedules = useQuery(queries.schedules(database.id))
  const add = (
    <ButtonLink to={`/databases/${database.id}/schedules/new`} icon={Plus}>
      Add schedule
    </ButtonLink>
  )
  return (
    <Section title="Schedules" action={schedules.data?.length ? add : undefined}>
      <Load query={schedules}>
        {(data) =>
          data.length === 0 ? (
            <Empty title="No backups are planned" action={add}>
              With a schedule this database is backed up by itself, for example every night.
            </Empty>
          ) : (
            <ul className="grid gap-3">
              {data.map((schedule) => (
                <ScheduleCard key={schedule.id} schedule={schedule} />
              ))}
            </ul>
          )
        }
      </Load>
    </Section>
  )
}

function ScheduleCard({ schedule }: { schedule: Schedule }) {
  const navigate = useNavigate()
  const [open, setOpen] = useState<'delete' | null>(null)
  const running = schedule.lastRun !== null && isActive(schedule.lastRun)
  const extras = [
    schedule.testRestore && schedule.options.contents !== 'data' && 'restored as a test',
    schedule.offsite && 'copied off-site',
  ].filter((extra) => extra !== false)
  const limits = describeLimits(schedule.options)

  const toggle = async (enabled: boolean) => {
    try {
      const saved = await api<Schedule>('POST', `/schedules/${schedule.id}/toggle`, { enabled })
      queryClient.setQueryData<Schedule[]>(queries.schedules(schedule.databaseId).queryKey, (list) =>
        list?.map((each) => (each.id === saved.id ? saved : each)),
      )
    } catch (error) {
      toast({ state: 'bad', text: toApiError(error).message })
    }
  }
  const run = async () => {
    try {
      const started = await api<Run>('POST', `/schedules/${schedule.id}/run`)
      navigate(`/activity/${started.id}`)
    } catch (error) {
      toast({ state: 'bad', text: toApiError(error).message })
    }
  }
  return (
    <li className="panel p-4 sm:p-5">
      <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
        <div className="min-w-0 flex-1 basis-72">
          <h3 className="text-lg/7">{schedule.name}</h3>
          <p>
            {describeCron(schedule.cron)}
            <span className="text-muted"> ({schedule.timezone})</span>
          </p>
          <p className="text-muted">
            {describeRetention(schedule.retention)}.
            {extras.length > 0 && ` Each one is ${joinWords(extras)}.`}
          </p>
          {limits && <p>{limits}</p>}
          <p className="mt-1">
            {!schedule.enabled ? (
              <StateLabel state="none">Switched off</StateLabel>
            ) : schedule.retryAt ? (
              <StateLabel state="warn">
                It failed. Next try <Ago at={schedule.retryAt} />
              </StateLabel>
            ) : schedule.nextRunAt ? (
              <>
                Next backup <Ago at={schedule.nextRunAt} />
              </>
            ) : null}
          </p>
        </div>
        <Switch checked={schedule.enabled} label={`Schedule ${schedule.name}`} onChange={toggle} />
      </div>
      <div className="mt-3 -ml-3 flex flex-wrap gap-1">
        <Button look="quiet" icon={Play} busy={running} onClick={run}>
          {running ? 'Running…' : 'Run now'}
        </Button>
        <ButtonLink
          look="quiet"
          icon={Pencil}
          to={`/databases/${schedule.databaseId}/schedules/${schedule.id}`}
        >
          Change
        </ButtonLink>
        <Button look="quiet" icon={Trash2} onClick={() => setOpen('delete')}>
          Delete
        </Button>
      </div>
      {open === 'delete' && (
        <Confirm
          title={`Delete “${schedule.name}”?`}
          action="Delete schedule"
          onClose={() => setOpen(null)}
          onConfirm={async () => {
            await api('DELETE', `/schedules/${schedule.id}`)
            await queryClient.invalidateQueries({ queryKey: ['schedules'] })
            toast('The schedule was deleted. Its backups are kept.')
          }}
        >
          <p>
            No new backups will be made by it. The backups it already made are kept, and from then on they
            stay until you delete them yourself.
          </p>
        </Confirm>
      )}
    </li>
  )
}

function Switch({
  checked,
  label,
  onChange,
}: {
  checked: boolean
  label: string
  onChange: (checked: boolean) => void
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      onClick={() => onChange(!checked)}
      className="group flex min-h-11 items-center gap-2.5 rounded-lg px-1 text-muted"
    >
      <span className="flex h-6 w-11 items-center rounded-full border-2 border-edge bg-surface px-0.5 transition-colors group-aria-checked:border-ink group-aria-checked:bg-ink">
        <span className="size-4 rounded-full bg-edge transition-transform group-aria-checked:translate-x-5 group-aria-checked:bg-surface" />
      </span>
      <span aria-hidden className="w-7 text-left">
        {checked ? 'On' : 'Off'}
      </span>
    </button>
  )
}

function RecentBackups({ database }: { database: Database }) {
  const backups = useInfiniteQuery(lists.backups({ database: database.id, limit: 5 }))
  const all = `/backups?database=${database.id}`
  return (
    <Section
      title="Backups"
      action={
        database.backupCount > 5 && (
          <Link to={all} className="link rounded py-1 text-muted">
            Show all {database.backupCount}
          </Link>
        )
      }
    >
      <Load query={backups}>
        {({ pages }) => {
          const items = pages[0]?.items ?? []
          return items.length === 0 ? (
            <Empty title="No backup yet">They appear here as soon as the first one is made.</Empty>
          ) : (
            <BackupTable backups={items} hideDatabase />
          )
        }}
      </Load>
    </Section>
  )
}

function Connection({ database, onDelete }: { database: Database; onDelete: () => void }) {
  const [asked, setAsked] = useState(false)
  const inspection = useQuery({ ...queries.inspection(database.id), enabled: asked })
  const check = () => {
    if (asked) void inspection.refetch()
    setAsked(true)
  }
  return (
    <Section title="Connection">
      <div className="panel p-4 sm:p-5">
        <Facts
          items={[
            ['Server', <span key="host" className="font-mono">{`${database.host}:${database.port}`}</span>],
            [
              'Database',
              <span key="db" className="font-mono">
                {database.dbname}
              </span>,
            ],
            [
              'User',
              <span key="user" className="font-mono">
                {database.username}
              </span>,
            ],
            database.serverVersion !== null && ['Version', `PostgreSQL ${database.serverVersion}`],
            database.sizeBytes !== null && ['Size', formatBytes(database.sizeBytes)],
          ]}
        />
        <div className="mt-4 flex flex-wrap gap-2">
          <Button busy={inspection.isFetching} onClick={check}>
            Test connection
          </Button>
          <ButtonLink icon={Pencil} to={`/databases/${database.id}/edit`}>
            Change
          </ButtonLink>
          <Button icon={Trash2} onClick={onDelete}>
            Remove
          </Button>
        </div>
        {asked && !inspection.isFetching && (
          <div className="mt-4">
            {inspection.error && <Problem error={inspection.error} />}
            {inspection.data && !inspection.error && <InspectionResult found={inspection.data} />}
          </div>
        )}
      </div>
    </Section>
  )
}

function DeleteDatabase({ database, onClose }: { database: Database; onClose: () => void }) {
  const navigate = useNavigate()
  const [deleteBackups, setDeleteBackups] = useState(false)
  const { backupCount, scheduleCount } = database
  return (
    <Confirm
      title={`Remove ${database.name}?`}
      action={deleteBackups ? `Remove it and delete ${plural(backupCount, 'backup')}` : 'Remove database'}
      onClose={onClose}
      onConfirm={async () => {
        await api('DELETE', `/databases/${database.id}`, { deleteBackups })
        toast(`${database.name} was removed from ${settings.title}.`)
        navigate('/')
        queryClient.removeQueries({ queryKey: ['databases', database.id] })
        void queryClient.invalidateQueries()
      }}
    >
      <p>
        The database itself is not touched. This app forgets the connection
        {scheduleCount > 0 && ` and its ${plural(scheduleCount, 'schedule')}`}, so no new backups are made.
      </p>
      {backupCount > 0 && (
        <CheckField
          label={`Also delete its ${plural(backupCount, 'backup')}`}
          hint="Everywhere, off-site copies included. This cannot be undone. Without this they stay in the list."
          checked={deleteBackups}
          onChange={setDeleteBackups}
        />
      )}
    </Confirm>
  )
}
