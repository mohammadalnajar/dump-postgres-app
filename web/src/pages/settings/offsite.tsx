import { useQuery } from '@tanstack/react-query'
import { Search } from 'lucide-react'
import { useState } from 'react'
import { Link, useNavigate } from 'react-router'
import { plural } from '../../../../shared/format.ts'
import type { OffsiteInput } from '../../../../shared/schemas.ts'
import type { FoundOffsite, OffsiteSettings } from '../../../../shared/types.ts'
import { type ApiError, api, toApiError } from '../../lib/api.ts'
import { queries, queryClient } from '../../lib/queries.ts'
import { toast } from '../../lib/toast.ts'
import { Button } from '../../ui/button.tsx'
import { CheckField, Form, LeaveGuard, SecretField, SelectField, TextField, useForm } from '../../ui/form.tsx'
import { Load, Page, Problem, Section } from '../../ui/page.tsx'
import { Notice } from '../../ui/state.tsx'
import { BACK } from './settings.tsx'

export function OffsitePage() {
  const saved = useQuery(queries.settings)
  return (
    <Page
      narrow
      title="Off-site copies"
      lead="A copy in another place survives when this server is lost, stolen or encrypted by an attacker. Any storage service that speaks the S3 language works."
      back={BACK}
    >
      <Load form query={saved}>
        {({ offsite }) => (
          <>
            <OffsiteForm saved={offsite} />
            {offsite.enabled && <FindBackups bucket={offsite.bucket} />}
          </>
        )}
      </Load>
    </Page>
  )
}

/** How each service writes its address. What stands between < and > has to be replaced. */
const SERVICES = {
  other: { label: 'Another service', endpoint: '', region: 'us-east-1' },
  aws: { label: 'Amazon S3', endpoint: 'https://s3.<region>.amazonaws.com', region: '<region>' },
  r2: { label: 'Cloudflare R2', endpoint: 'https://<account-id>.r2.cloudflarestorage.com', region: 'auto' },
  b2: { label: 'Backblaze B2', endpoint: 'https://s3.<region>.backblazeb2.com', region: '<region>' },
  hetzner: { label: 'Hetzner', endpoint: 'https://<location>.your-objectstorage.com', region: '<location>' },
  wasabi: { label: 'Wasabi', endpoint: 'https://s3.<region>.wasabisys.com', region: '<region>' },
  minio: { label: 'MinIO, or my own server', endpoint: 'https://<host>:9000', region: 'us-east-1' },
} as const
type Service = keyof typeof SERVICES

const guess = (endpoint: string): Service => {
  const part = {
    'amazonaws.com': 'aws',
    'r2.cloudflarestorage.com': 'r2',
    'backblazeb2.com': 'b2',
    'your-objectstorage.com': 'hetzner',
    'wasabisys.com': 'wasabi',
  } as const
  return Object.entries(part).find(([host]) => endpoint.includes(host))?.[1] ?? 'other'
}

function OffsiteForm({ saved }: { saved: OffsiteSettings }) {
  const navigate = useNavigate()
  const [service, setService] = useState(() => guess(saved.endpoint))
  const [testing, setTesting] = useState(false)
  const [result, setResult] = useState<ApiError | { canDelete: boolean } | null>(null)
  const { hasSecret, ...values } = saved
  const form = useForm<OffsiteInput, unknown>(
    { ...values, region: values.region || 'us-east-1' },
    (value) => api('PUT', '/settings/offsite', value),
    () => {
      void queryClient.invalidateQueries(queries.settings)
      toast(form.value.enabled ? 'Off-site copies are on. Now switch them on in your schedules.' : 'Saved.')
      navigate('/settings')
    },
  )
  const { value, set } = form
  const test = async () => {
    setTesting(true)
    setResult(null)
    try {
      setResult(await api<{ canDelete: boolean }>('POST', '/settings/offsite/test', value))
    } catch (error) {
      setResult(toApiError(error))
    } finally {
      setTesting(false)
    }
  }
  return (
    <>
      <Form
        form={form}
        action={value.enabled ? 'Test and save' : 'Save'}
        cancel={
          value.enabled && (
            <Button busy={testing} onClick={test}>
              Only test
            </Button>
          )
        }
      >
        <div className="panel grid gap-5 p-5 sm:p-6">
          <CheckField
            label="Keep copies off-site"
            checked={value.enabled}
            onChange={(enabled) => set({ enabled })}
            hint="You choose per schedule which backups are copied."
          />
          {value.enabled && (
            <>
              <SelectField<Service>
                name="service"
                label="Service"
                value={service}
                onChange={(next) => {
                  setService(next)
                  const { endpoint, region } = SERVICES[next]
                  set({ endpoint, region })
                }}
                options={(Object.keys(SERVICES) as Service[]).map((key) => ({
                  value: key,
                  label: SERVICES[key].label,
                }))}
              />
              <TextField
                name="endpoint"
                label="Address (endpoint)"
                mono
                inputMode="url"
                value={value.endpoint}
                onChange={(endpoint) => set({ endpoint: endpoint.trim() })}
                placeholder="https://s3.example.com"
                hint={
                  value.endpoint.includes('<')
                    ? 'Replace the part between < and > with your own. Your service shows it next to the bucket.'
                    : 'Without the name of the bucket.'
                }
              />
              <div className="grid gap-5 sm:grid-cols-2">
                <TextField
                  name="bucket"
                  label="Bucket"
                  mono
                  value={value.bucket}
                  onChange={(bucket) => set({ bucket: bucket.trim() })}
                />
                <TextField
                  name="region"
                  label="Region"
                  mono
                  value={value.region}
                  onChange={(region) => set({ region: region.trim() })}
                />
              </div>
              <TextField
                name="prefix"
                label="Folder in the bucket"
                optional
                mono
                value={value.prefix}
                onChange={(prefix) => set({ prefix })}
                placeholder="postgres"
              />
              <div className="grid gap-5 sm:grid-cols-2">
                <TextField
                  name="accessKeyId"
                  label="Access key"
                  mono
                  value={value.accessKeyId}
                  onChange={(accessKeyId) => set({ accessKeyId: accessKeyId.trim() })}
                />
                <SecretField
                  name="secretAccessKey"
                  label="Secret key"
                  autoComplete="new-password"
                  placeholder={hasSecret ? 'Saved. Type to replace it' : ''}
                  value={value.secretAccessKey ?? ''}
                  onChange={(secret) => set({ secretAccessKey: secret.trim() || undefined })}
                />
              </div>
              <CheckField
                label="Delete the copy when the backup is deleted"
                checked={value.mirrorDeletes}
                onChange={(mirrorDeletes) => set({ mirrorDeletes })}
                hint="Off is safer: whoever breaks into this server then cannot make the copies disappear. Let the storage service delete old files by itself."
              />
            </>
          )}
        </div>
        {result instanceof Error && <Problem error={result} />}
        {result && !(result instanceof Error) && (
          <Notice state="good" role="status" title="The storage works">
            <p>
              A small file was written and read back.{' '}
              {!result.canDelete &&
                !value.mirrorDeletes &&
                'This key cannot delete anything, which protects your copies well.'}
            </p>
            {!result.canDelete && value.mirrorDeletes && (
              <p>But this key may not delete files, so old copies will stay there.</p>
            )}
          </Notice>
        )}
      </Form>
      <LeaveGuard dirty={form.dirty} />
    </>
  )
}

function FindBackups({ bucket }: { bucket: string }) {
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<ApiError | FoundOffsite | null>(null)
  const find = async () => {
    setBusy(true)
    setResult(null)
    try {
      setResult(await api<FoundOffsite>('POST', '/settings/offsite/find'))
    } catch (error) {
      setResult(toApiError(error))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Section
      title="Starting again after a disaster?"
      lead={`On a new server this puts the backups that are in ${bucket} back in the list, so you can restore them.`}
    >
      <Button icon={Search} busy={busy} onClick={find}>
        Look for backups
      </Button>
      <div className="mt-3">
        {result instanceof Error && <Problem error={result} />}
        {result && !(result instanceof Error) && (
          <Notice state={result.skipped > 0 ? 'warn' : 'good'} role="status">
            {result.found > 0 && (
              <p>
                {plural(result.found, 'backup')} found. {result.found === 1 ? 'It is' : 'They are'} in the
                list now, under{' '}
                <Link to="/backups" className="link">
                  Backups
                </Link>
                .
              </p>
            )}
            {result.found + result.skipped === 0 && (
              <p>There is nothing new. Everything in the storage is already in the list.</p>
            )}
            {result.example && (
              <p className={result.found > 0 ? 'mt-2' : ''}>
                {plural(result.skipped, 'backup')} could not be added
                {result.skipped === 1 ? ': ' : ', for example '}
                <span className="font-mono break-all">{result.example.key}</span>. {result.example.reason}
              </p>
            )}
          </Notice>
        )}
      </div>
    </Section>
  )
}
