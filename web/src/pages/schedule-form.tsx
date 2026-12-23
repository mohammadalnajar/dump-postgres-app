import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { useNavigate, useParams } from 'react-router'
import {
  DAY_NAMES,
  type Frequency,
  fromCron,
  nextRuns,
  type SimpleSchedule,
  toCron,
} from '../../../shared/cron.ts'
import { DEFAULT_DUMP_OPTIONS } from '../../../shared/options.ts'
import { describeRetention, RETENTION_PRESETS } from '../../../shared/retention.ts'
import type { RetentionPolicy, ScheduleInput } from '../../../shared/schemas.ts'
import type { Database, Run, Schedule } from '../../../shared/types.ts'
import { type ApiError, api, toApiError } from '../lib/api.ts'
import { queries } from '../lib/queries.ts'
import { localZone, settings } from '../lib/settings.ts'
import { formatInZone, useNow } from '../lib/time.ts'
import { toast } from '../lib/toast.ts'
import { ButtonLink } from '../ui/button.tsx'
import { DumpOptionsFields } from '../ui/dump-options.tsx'
import { ExtraSafety } from '../ui/extras.tsx'
import {
  CheckField,
  ChoiceField,
  Form,
  type FormState,
  LeaveGuard,
  More,
  NumberField,
  SelectField,
  TextField,
  useForm,
} from '../ui/form.tsx'
import { Load, Page } from '../ui/page.tsx'

export function NewSchedulePage() {
  const { id = '' } = useParams()
  const database = useQuery(queries.database(id))
  const system = useQuery(queries.system)
  const saved = useQuery(queries.settings)
  return (
    <Load query={database}>
      {(data) => (
        <Load query={system}>
          {({ testRestore }) => (
            <Load query={saved}>
              {({ offsite }) => (
                <ScheduleForm database={data} canTest={testRestore.available} canCopy={offsite.enabled} />
              )}
            </Load>
          )}
        </Load>
      )}
    </Load>
  )
}

export function EditSchedulePage() {
  const { id = '', scheduleId } = useParams()
  const database = useQuery(queries.database(id))
  const schedules = useQuery(queries.schedules(id))
  return (
    <Load query={database}>
      {(data) => (
        <Load form query={schedules}>
          {(list) => {
            const schedule = list.find((each) => each.id === scheduleId)
            return schedule ? (
              <ScheduleForm key={schedule.id} database={data} schedule={schedule} />
            ) : (
              <Page title="This schedule does not exist" back={{ to: `/databases/${id}`, label: data.name }}>
                <p>It was deleted, or the address is wrong.</p>
              </Page>
            )
          }}
        </Load>
      )}
    </Load>
  )
}

interface Values extends ScheduleInput {
  /** Make a backup as soon as this is saved. */
  now: boolean
}

function ScheduleForm({
  database,
  schedule,
  canTest = false,
  canCopy = false,
}: {
  database: Database
  schedule?: Schedule
  canTest?: boolean
  canCopy?: boolean
}) {
  const navigate = useNavigate()
  const back = `/databases/${database.id}`
  const first = !schedule && database.scheduleCount === 0
  const initial: Values = schedule
    ? { ...schedule, now: false }
    : {
        databaseId: database.id,
        name: 'Every night',
        cron: '0 3 * * *',
        timezone: localZone,
        enabled: true,
        options: DEFAULT_DUMP_OPTIONS,
        retention: RETENTION_PRESETS.balanced,
        testRestore: canTest,
        offsite: canCopy,
        heartbeatUrl: null,
        now: database.backupCount === 0,
      }
  const form = useForm<Values, { run?: Run; problem?: ApiError }>(
    initial,
    async ({ now, ...input }) => {
      const saved = await api<Schedule>(
        schedule ? 'PUT' : 'POST',
        schedule ? `/schedules/${schedule.id}` : '/schedules',
        input,
      )
      if (!now) return {}
      // The schedule exists from here on. An error in the form would invite people to save it twice.
      try {
        return { run: await api<Run>('POST', `/schedules/${saved.id}/run`) }
      } catch (error) {
        return { problem: toApiError(error) }
      }
    },
    ({ run, problem }) => {
      const done = schedule ? 'The schedule was saved.' : 'The schedule is on.'
      toast(
        problem
          ? { state: 'warn', text: `${done} The first backup could not be started: ${problem.message}` }
          : done,
      )
      navigate(run ? `/activity/${run.id}` : back)
    },
  )
  const { value, set } = form
  return (
    <Page
      narrow
      title={schedule ? 'Change the schedule' : first ? 'When should it be backed up?' : 'Add a schedule'}
      lead={first ? `${database.name} is connected. These settings suit most databases.` : database.name}
      back={{ to: back, label: database.name }}
    >
      <Form
        form={form}
        action={schedule ? 'Save' : 'Switch on'}
        cancel={
          <ButtonLink look="quiet" to={back}>
            {first ? 'Not now' : 'Cancel'}
          </ButtonLink>
        }
      >
        <div className="panel grid gap-5 p-5 sm:p-6">
          <TextField
            name="name"
            label="Name"
            autoCapitalize="sentences"
            value={value.name}
            onChange={(name) => set({ name })}
          />
          <WhenFields form={form} />
        </div>
        <div className="panel p-5 sm:p-6">
          <KeepFields value={value.retention} onChange={(retention) => set({ retention })} />
        </div>
        <div className="panel p-5 sm:p-6">
          <ExtraSafety
            testRestore={value.testRestore}
            offsite={value.offsite}
            onlyRows={value.options.contents === 'data'}
            onChange={set}
          />
        </div>
        <More label="What is in the backup">
          <DumpOptionsFields
            databaseId={database.id}
            value={value.options}
            onChange={(options) => set({ options })}
          />
        </More>
        <More label="Outside monitor" open={value.heartbeatUrl !== null}>
          <TextField
            name="heartbeatUrl"
            label="Address to call after every good backup"
            optional
            mono
            inputMode="url"
            placeholder="https://hc-ping.com/…"
            value={value.heartbeatUrl ?? ''}
            onChange={(url) => set({ heartbeatUrl: url.trim() || null })}
            hint="A service like Healthchecks.io or Uptime Kuma then warns you when the call stays away. That is the only way to notice that this whole server is down."
          />
        </More>
        {!schedule && (
          <CheckField
            label={
              database.backupCount === 0
                ? 'Make the first backup right away'
                : 'Also make a backup right away'
            }
            hint="Then you see at once whether everything works."
            checked={value.now}
            onChange={(now) => set({ now })}
          />
        )}
      </Form>
      <LeaveGuard dirty={form.dirty} />
    </Page>
  )
}

const FREQUENCIES: { value: Frequency; label: string }[] = [
  { value: 'hourly', label: 'Several times a day' },
  { value: 'daily', label: 'Every day' },
  { value: 'weekly', label: 'Every week' },
  { value: 'monthly', label: 'Every month' },
  { value: 'custom', label: 'My own cron pattern' },
]

function suggestName({ frequency, everyHours, hour }: SimpleSchedule): string {
  if (frequency === 'hourly') return everyHours === 1 ? 'Every hour' : `Every ${everyHours} hours`
  if (frequency === 'weekly') return 'Every week'
  if (frequency === 'monthly') return 'Every month'
  return hour < 6 || hour > 20 ? 'Every night' : 'Every day'
}

const two = (value: number) => String(value).padStart(2, '0')

function WhenFields({ form }: { form: FormState<Values> }) {
  const { value, set } = form
  const [simple, setSimple] = useState(() => fromCron(value.cron))
  const change = (changes: Partial<SimpleSchedule>) => {
    const next = { ...simple, ...changes }
    // The text field starts with what was chosen so far.
    next.cron = toCron(next)
    setSimple(next)
    // The name follows the choice, until somebody gives the schedule a name of its own.
    set({ cron: next.cron, name: value.name === suggestName(simple) ? suggestName(next) : value.name })
  }
  const zones = [
    { value: localZone, label: `${localZone} (yours)` },
    ...(settings.timezone === localZone
      ? []
      : [{ value: settings.timezone, label: `${settings.timezone} (the server)` }]),
    ...Intl.supportedValuesOf('timeZone')
      .filter((zone) => zone !== localZone && zone !== settings.timezone)
      .map((zone) => ({ value: zone, label: zone })),
  ]
  if (!zones.some((zone) => zone.value === value.timezone)) {
    zones.unshift({ value: value.timezone, label: value.timezone })
  }
  const hasTime = simple.frequency !== 'hourly' && simple.frequency !== 'custom'
  return (
    <>
      <div className="grid gap-5 sm:grid-cols-2">
        <SelectField
          name="frequency"
          label="How often"
          value={simple.frequency}
          onChange={(frequency) => change({ frequency })}
          options={FREQUENCIES}
        />
        {simple.frequency === 'hourly' && (
          <SelectField
            name="cron"
            label="Every"
            value={simple.everyHours}
            onChange={(everyHours) => change({ everyHours })}
            options={[1, 2, 3, 4, 6, 8, 12].map((hours) => ({
              value: hours,
              label: hours === 1 ? 'hour' : `${hours} hours`,
            }))}
          />
        )}
        {hasTime && (
          <TextField
            name="cron"
            label="At"
            type="time"
            value={`${two(simple.hour)}:${two(simple.minute)}`}
            onChange={(time) => {
              const [hour, minute] = time.split(':').map(Number)
              if (hour !== undefined && minute !== undefined && !Number.isNaN(hour + minute))
                change({ hour, minute })
            }}
          />
        )}
        {simple.frequency === 'custom' && (
          <TextField
            name="cron"
            label="Cron pattern"
            mono
            value={simple.cron}
            onChange={(cron) => change({ cron })}
            hint="Minute, hour, day of the month, month, day of the week."
          />
        )}
      </div>
      {simple.frequency === 'weekly' && (
        <Weekdays value={simple.weekdays} onChange={(weekdays) => change({ weekdays })} />
      )}
      {simple.frequency === 'monthly' && (
        <SelectField
          name="monthDay"
          label="On day"
          className="sm:max-w-40"
          value={simple.monthDay}
          onChange={(monthDay) => change({ monthDay })}
          options={Array.from({ length: 28 }, (_, index) => ({ value: index + 1, label: String(index + 1) }))}
        />
      )}
      <SelectField
        name="timezone"
        label="Time zone"
        value={value.timezone}
        onChange={(timezone) => set({ timezone })}
        options={zones}
      />
      <NextRuns cron={value.cron} timezone={value.timezone} />
    </>
  )
}

function Weekdays({ value, onChange }: { value: number[]; onChange: (days: number[]) => void }) {
  return (
    <fieldset>
      <legend className="mb-1.5 font-semibold">On these days</legend>
      <div className="flex flex-wrap gap-2">
        {[1, 2, 3, 4, 5, 6, 0].map((day) => {
          const name = DAY_NAMES[day]!
          const last = value.length === 1 && value[0] === day
          return (
            <label
              key={day}
              className="relative flex min-h-11 min-w-13 cursor-pointer items-center justify-center rounded-lg border border-edge px-2.5 has-checked:border-ink has-checked:bg-ink has-checked:font-semibold has-checked:text-surface has-focus-visible:outline-3 has-focus-visible:outline-offset-2 has-focus-visible:outline-live-fill"
            >
              <input
                type="checkbox"
                aria-label={name}
                className="absolute inset-0 size-full opacity-0"
                checked={value.includes(day)}
                // One day has to stay, or the backup would never run.
                onChange={() =>
                  !last &&
                  onChange(value.includes(day) ? value.filter((each) => each !== day) : [...value, day])
                }
              />
              <span aria-hidden>{name.slice(0, 2)}</span>
            </label>
          )
        })}
      </div>
    </fieldset>
  )
}

/** Proof that the pattern means what somebody thinks it means. */
function NextRuns({ cron, timezone }: { cron: string; timezone: string }) {
  const now = useNow()
  const next = nextRuns(cron, timezone, 3, new Date(now))
  return (
    <div role="status" className="rounded-lg bg-sunken px-4 py-3">
      {next.length === 0 ? (
        <p className="font-semibold">This pattern never runs. Check it.</p>
      ) : (
        <>
          <p className="font-semibold">Next backups</p>
          <ul>
            {next.map((at) => (
              <li key={at}>{formatInZone(at, timezone)}</li>
            ))}
          </ul>
        </>
      )}
    </div>
  )
}

type Preset = keyof typeof RETENTION_PRESETS | 'custom'

const presetOf = (policy: RetentionPolicy): Preset =>
  (Object.keys(RETENTION_PRESETS) as (keyof typeof RETENTION_PRESETS)[]).find((name) =>
    (Object.keys(policy) as (keyof RetentionPolicy)[]).every(
      (key) => RETENTION_PRESETS[name][key] === policy[key],
    ),
  ) ?? 'custom'

function KeepFields({
  value,
  onChange,
}: {
  value: RetentionPolicy
  onChange: (value: RetentionPolicy) => void
}) {
  const [preset, setPreset] = useState<Preset>(() => presetOf(value))
  const complete = Object.values(value).every((each) => !Number.isNaN(each))
  return (
    <div className="grid gap-5">
      <ChoiceField<Preset>
        name="retention"
        label="How long backups are kept"
        value={preset}
        onChange={(next) => {
          setPreset(next)
          if (next !== 'custom') onChange(RETENTION_PRESETS[next])
        }}
        choices={[
          {
            value: 'balanced',
            label: 'Fewer as they get older',
            hint: 'One a day for a week, one a week for a month, one a month for a year. Goes back far and uses little space.',
          },
          { value: 'month', label: 'Everything from the last 30 days' },
          { value: 'last', label: 'The last 10' },
          { value: 'everything', label: 'Everything', hint: 'Nothing is ever deleted. Watch your disk.' },
          { value: 'custom', label: 'My own rules' },
        ]}
      />
      {preset === 'custom' && (
        <>
          <div className="grid gap-5 sm:grid-cols-2">
            <NumberField
              name="retention.keepLast"
              label="The newest"
              unit="backups"
              value={value.keepLast}
              onChange={(keepLast) => onChange({ ...value, keepLast })}
            />
            <NumberField
              name="retention.keepDays"
              label="Everything from the last"
              unit="days"
              value={value.keepDays}
              onChange={(keepDays) => onChange({ ...value, keepDays })}
            />
            <NumberField
              name="retention.daily"
              label="One a day for"
              unit="days"
              value={value.daily}
              onChange={(daily) => onChange({ ...value, daily })}
            />
            <NumberField
              name="retention.weekly"
              label="One a week for"
              unit="weeks"
              value={value.weekly}
              onChange={(weekly) => onChange({ ...value, weekly })}
            />
            <NumberField
              name="retention.monthly"
              label="One a month for"
              unit="months"
              value={value.monthly}
              onChange={(monthly) => onChange({ ...value, monthly })}
            />
          </div>
          <p role="status" className="rounded-lg bg-sunken px-4 py-3">
            {complete
              ? `${describeRetention(value)}.`
              : 'Enter a number in every field. Use 0 for a rule you do not need.'}
          </p>
        </>
      )}
      <p className="text-muted">
        The newest backup always stays, and so do backups that you marked to keep. Only backups of this
        schedule are deleted.
      </p>
    </div>
  )
}
