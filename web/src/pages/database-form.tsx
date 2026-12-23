import { useQuery } from '@tanstack/react-query'
import { type ReactNode, useRef, useState } from 'react'
import { useNavigate, useParams } from 'react-router'
import { connectionAdvice, parseConnectionString } from '../../../shared/connection.ts'
import { formatBytes, plural } from '../../../shared/format.ts'
import { SSL_LABELS, SSL_MODES } from '../../../shared/options.ts'
import type { DatabaseInput } from '../../../shared/schemas.ts'
import type { Database, Inspection } from '../../../shared/types.ts'
import { type ApiError, api, toApiError } from '../lib/api.ts'
import { queries, queryClient } from '../lib/queries.ts'
import { toast } from '../lib/toast.ts'
import { Button, ButtonLink } from '../ui/button.tsx'
import {
  AreaField,
  Form,
  type FormState,
  LeaveGuard,
  More,
  NumberField,
  SecretField,
  SelectField,
  TextField,
  useForm,
} from '../ui/form.tsx'
import { Load, Page, Problem } from '../ui/page.tsx'
import { Notice } from '../ui/state.tsx'

type Values = Omit<DatabaseInput, 'password' | 'sslRootCert'> & { password?: string; sslRootCert?: string }

const NEW: Values = {
  name: '',
  host: '',
  port: 5432,
  dbname: '',
  username: '',
  password: '',
  sslMode: 'prefer',
}

const SSL = SSL_MODES.map((value) => ({
  value,
  label: value === 'prefer' ? `${SSL_LABELS[value]} (usual choice)` : SSL_LABELS[value],
}))

/** Fills the form from what a hosting dashboard lets people copy. */
function PasteField({ form }: { form: FormState<Values> }) {
  const [text, setText] = useState('')
  const [result, setResult] = useState('')
  const read = (value: string) => {
    const found = parseConnectionString(value)
    if (!found) {
      setText(value)
      setResult(
        value.trim() && 'This does not look like a connection string. Fill in the fields below yourself.',
      )
      return
    }
    // The password does not stay behind in this visible field.
    setText('')
    setResult(
      found.password
        ? 'Filled in. Check the fields below.'
        : 'Filled in, but there was no password in it. Add it below.',
    )
    form.set({
      ...found,
      password: found.password ?? '',
      sslMode: found.sslMode ?? 'prefer',
      name: form.value.name || found.dbname,
    })
  }
  return (
    <div>
      <TextField
        name="connection-string"
        label="Connection string"
        optional
        mono
        placeholder="postgres://user:password@host:5432/database"
        value={text}
        onChange={(value) => {
          // Pasted text is read at once, typed text when it is finished.
          if (value.length > text.length + 5) return read(value)
          setText(value)
          setResult('')
        }}
        onBlur={() => text && read(text)}
        onKeyDown={(event) => {
          if (event.key !== 'Enter' || !text) return
          event.preventDefault()
          read(text)
        }}
        hint="Copy it from your hosting dashboard or your .env file. The fields below are then filled in for you."
      />
      <p role="status" className="mt-1 font-semibold">
        {result}
      </p>
    </div>
  )
}

function ConnectionFields({ form, saved }: { form: FormState<Values>; saved?: Database }) {
  const { value, set } = form
  const system = useQuery(queries.system)
  const advice = connectionAdvice(value.host, value.port, system.data?.inContainer ?? false)
  const sslTouched = value.sslMode !== 'prefer' || value.sslRootCert !== undefined || saved?.hasRootCert
  return (
    <>
      <TextField
        name="name"
        label="Name"
        value={value.name}
        onChange={(name) => set({ name })}
        hint="How you want to see it in this app, for example “Shop, production”."
      />
      <div className="grid gap-5 sm:grid-cols-[1fr_7rem]">
        <TextField name="host" label="Host" mono value={value.host} onChange={(host) => set({ host })} />
        <NumberField name="port" label="Port" value={value.port} onChange={(port) => set({ port })} />
      </div>
      {advice && (
        <Notice
          state="warn"
          action={
            advice.fix && (
              <Button
                onClick={() =>
                  set({ host: advice.fix?.host ?? value.host, port: advice.fix?.port ?? value.port })
                }
              >
                {advice.fix.label}
              </Button>
            )
          }
        >
          <p>{advice.message}</p>
        </Notice>
      )}
      <TextField
        name="dbname"
        label="Database"
        mono
        value={value.dbname}
        onChange={(dbname) => set({ dbname })}
      />
      <div className="grid gap-5 sm:grid-cols-2">
        <TextField
          name="username"
          label="User"
          mono
          value={value.username}
          onChange={(username) => set({ username })}
        />
        <SecretField
          name="password"
          label="Password"
          autoComplete="new-password"
          placeholder={saved?.hasPassword ? 'Saved. Type to replace it' : ''}
          value={value.password ?? ''}
          onChange={(password) => set({ password: password || (saved ? undefined : '') })}
        />
      </div>
      <p className="-mt-3 text-[0.9375rem]/snug text-muted">
        A user that can only read is enough for backups. The password is saved encrypted.
      </p>
      <More label="Encrypted connection" open={sslTouched}>
        <SelectField
          name="sslMode"
          label="Connection to the server"
          value={value.sslMode}
          onChange={(sslMode) => set({ sslMode })}
          options={SSL}
        />
        {value.sslMode === 'verify-full' && (
          <AreaField
            name="sslRootCert"
            label="Certificate of the authority"
            optional
            mono
            placeholder={
              saved?.hasRootCert ? 'Saved. Paste another one to replace it' : '-----BEGIN CERTIFICATE-----'
            }
            value={value.sslRootCert ?? ''}
            onChange={(sslRootCert) => set({ sslRootCert })}
            hint="Only needed when your provider gives you one. Without it, the usual public authorities are trusted."
          />
        )}
      </More>
    </>
  )
}

/** What the test of a connection found out. */
export function InspectionResult({ found }: { found: Inspection }) {
  return (
    <div role="status" className="grid gap-3">
      <Notice state="good" title="The connection works">
        <p>
          PostgreSQL {found.serverVersion}, {formatBytes(found.sizeBytes)} in{' '}
          {plural(found.tables.length, 'table')}.{' '}
          {found.encrypted ? 'The connection is encrypted.' : 'The connection is not encrypted.'}
        </p>
      </Notice>
      {found.warnings.map((warning) => (
        <Notice key={warning} state="warn">
          <p>{warning}</p>
        </Notice>
      ))}
    </div>
  )
}

/** Tries the values in the form without saving them. */
function useConnectionTest(id?: string) {
  const [busy, setBusy] = useState(false)
  const [found, setFound] = useState<Inspection | null>(null)
  const [problem, setProblem] = useState<ApiError | null>(null)
  const test = async (value: Values) => {
    setBusy(true)
    setFound(null)
    setProblem(null)
    try {
      const { name: _, ...connection } = value
      setFound(await api<Inspection>('POST', '/databases/test', { ...connection, id }))
      return true
    } catch (error) {
      setProblem(toApiError(error))
      return false
    } finally {
      setBusy(false)
    }
  }
  const clear = () => {
    setFound(null)
    setProblem(null)
  }
  return { busy, found, problem, test, clear }
}

/** A wrong connection is found now, and not tonight when the first backup should run. */
class ConnectionFailed extends Error {}

function NewDatabase() {
  const navigate = useNavigate()
  const connection = useConnectionTest()
  /** Set for one attempt, by the button that saves without a connection. */
  const unchecked = useRef(false)
  const form = useForm(
    NEW,
    async (value) => {
      // What an earlier attempt found would hide what is wrong now.
      connection.clear()
      // Without these there is nothing to connect to, so let the server name what is missing.
      const complete = value.name && value.host && value.dbname && value.username
      if (!unchecked.current && complete && !(await connection.test(value))) throw new ConnectionFailed()
      return api<Database>('POST', '/databases', value)
    },
    (database) => {
      void queryClient.invalidateQueries({ queryKey: ['overview'] })
      navigate(`/databases/${database.id}/schedules/new`)
    },
  )
  const failed = connection.problem && Object.keys(connection.problem.fields).length === 0
  return (
    <>
      <PasteField form={form} />
      <hr className="my-6 border-line" />
      <Form
        form={
          failed
            ? { ...form, problem: null }
            : connection.problem
              ? { ...form, problem: connection.problem }
              : form
        }
        action="Connect and save"
      >
        <ConnectionFields form={form} />
        {failed && connection.problem && !form.busy && (
          <div className="grid gap-3">
            <Problem error={connection.problem} />
            <p className="flex flex-wrap items-center gap-x-3 gap-y-2 text-muted">
              Is the server only switched off for now?
              <Button
                onClick={() => {
                  unchecked.current = true
                  void form.submit().finally(() => {
                    unchecked.current = false
                  })
                }}
              >
                Save without a connection
              </Button>
            </p>
          </div>
        )}
      </Form>
      <LeaveGuard dirty={form.dirty} />
    </>
  )
}

export function NewDatabasePage() {
  return (
    <Page
      narrow
      title="Add a database"
      lead="First the connection. Next you choose when it is backed up."
      back={{ to: '/', label: 'Overview' }}
    >
      <div className="panel p-5 sm:p-6">
        <NewDatabase />
      </div>
    </Page>
  )
}

/** The overview, as long as there is nothing to show. */
export function FirstDatabase({ children }: { children?: ReactNode }) {
  return (
    <Page
      narrow
      title="Add your first database"
      lead="It takes two steps: connect the database, then choose when it is backed up. Every backup is read back to make sure that it works."
    >
      {children}
      <div className="panel p-5 sm:p-6">
        <NewDatabase />
      </div>
    </Page>
  )
}

export function EditDatabasePage() {
  const { id = '' } = useParams()
  const database = useQuery(queries.database(id))
  return (
    <Load form query={database}>
      {(data) => <EditDatabase key={data.id} database={data} />}
    </Load>
  )
}

function EditDatabase({ database }: { database: Database }) {
  const navigate = useNavigate()
  const back = `/databases/${database.id}`
  const connection = useConnectionTest(database.id)
  const { name, host, port, dbname, username, sslMode } = database
  const form = useForm<Values, Database>(
    { name, host, port, dbname, username, sslMode },
    (value) => api('PUT', `/databases/${database.id}`, value),
    (saved) => {
      queryClient.setQueryData(queries.database(saved.id).queryKey, saved)
      toast('The connection was saved.')
      navigate(back)
    },
  )
  return (
    <Page narrow title="Change the connection" lead={database.name} back={{ to: back, label: database.name }}>
      <div className="panel p-5 sm:p-6">
        <Form
          form={form}
          action="Save"
          cancel={
            <>
              <Button busy={connection.busy} onClick={() => connection.test(form.value)}>
                Test connection
              </Button>
              <ButtonLink look="quiet" to={back}>
                Cancel
              </ButtonLink>
            </>
          }
        >
          <ConnectionFields form={form} saved={database} />
          {connection.problem && <Problem error={connection.problem} />}
          {connection.found && <InspectionResult found={connection.found} />}
        </Form>
      </div>
      <LeaveGuard dirty={form.dirty} />
    </Page>
  )
}
