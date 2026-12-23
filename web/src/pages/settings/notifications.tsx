import { useQuery } from '@tanstack/react-query'
import { Send } from 'lucide-react'
import { useState } from 'react'
import { useNavigate } from 'react-router'
import type { NotificationInput } from '../../../../shared/schemas.ts'
import type { NotificationSettings } from '../../../../shared/types.ts'
import { type ApiError, api, toApiError } from '../../lib/api.ts'
import { queries, queryClient } from '../../lib/queries.ts'
import { toast } from '../../lib/toast.ts'
import { Button } from '../../ui/button.tsx'
import {
  CheckField,
  Form,
  LeaveGuard,
  NumberField,
  SecretField,
  SelectField,
  TextField,
  useForm,
} from '../../ui/form.tsx'
import { Load, Page, Problem } from '../../ui/page.tsx'
import { Notice } from '../../ui/state.tsx'
import { BACK } from './settings.tsx'

export function NotificationsPage() {
  const saved = useQuery(queries.settings)
  return (
    <Page
      narrow
      title="Notifications"
      lead="You get a message when a backup fails, when it works again, and when a backup is suspiciously small."
      back={BACK}
    >
      <Load form query={saved}>
        {({ notifications }) => <NotificationForm saved={notifications} />}
      </Load>
    </Page>
  )
}

type Email = NotificationInput['email']
/** The addresses are one text field. The server gets them as a list. */
type Values = Omit<NotificationInput, 'email'> & { email: Omit<Email, 'to'> & { to: string } }

const toInput = ({ email, ...rest }: Values): NotificationInput => ({
  ...rest,
  email: { ...email, to: email.to.split(/[\s,;]+/).filter(Boolean) },
})

const PORTS = { starttls: 587, tls: 465, none: 25 }

function NotificationForm({ saved }: { saved: NotificationSettings }) {
  const navigate = useNavigate()
  const [testing, setTesting] = useState(false)
  const [result, setResult] = useState<ApiError | 'sent' | null>(null)
  const { hasPassword, to, ...email } = saved.email
  const form = useForm<Values, unknown>(
    {
      email: { ...email, to: to.join(', ') },
      webhook: { enabled: saved.webhook.enabled, style: saved.webhook.style },
      onSuccess: saved.onSuccess,
    },
    (value) => api('PUT', '/settings/notifications', toInput(value)),
    () => {
      void queryClient.invalidateQueries(queries.settings)
      toast('The notifications were saved.')
      navigate('/settings')
    },
  )
  const { value, set } = form
  const setEmail = (changes: Partial<Values['email']>) => set({ email: { ...value.email, ...changes } })
  const setWebhook = (changes: Partial<Values['webhook']>) =>
    set({ webhook: { ...value.webhook, ...changes } })
  const test = async () => {
    setTesting(true)
    setResult(null)
    try {
      await api('POST', '/settings/notifications/test', toInput(value))
      setResult('sent')
    } catch (error) {
      setResult(toApiError(error))
    } finally {
      setTesting(false)
    }
  }
  const on = value.email.enabled || value.webhook.enabled
  return (
    <>
      <Form
        form={form}
        action="Save"
        cancel={
          on && (
            <Button icon={Send} busy={testing} onClick={test}>
              Send a test message
            </Button>
          )
        }
      >
        <div className="panel grid gap-5 p-5 sm:p-6">
          <CheckField
            label="By e-mail"
            checked={value.email.enabled}
            onChange={(enabled) => setEmail({ enabled })}
            hint="Through any mail server that you can send with."
          />
          {value.email.enabled && (
            <>
              <TextField
                name="email.to"
                label="Send to"
                value={value.email.to}
                onChange={(addresses) => setEmail({ to: addresses })}
                placeholder="you@example.com"
                hint="Separate several addresses with a comma."
              />
              <TextField
                name="email.from"
                label="Sender"
                value={value.email.from}
                onChange={(from) => setEmail({ from })}
                placeholder="backups@example.com"
                hint="An address that your mail server lets you send from."
              />
              <div className="grid gap-5 sm:grid-cols-[1fr_7rem]">
                <TextField
                  name="email.host"
                  label="Mail server"
                  mono
                  value={value.email.host}
                  onChange={(host) => setEmail({ host })}
                  placeholder="smtp.example.com"
                />
                <NumberField
                  name="email.port"
                  label="Port"
                  value={value.email.port}
                  onChange={(port) => setEmail({ port })}
                />
              </div>
              <SelectField
                name="email.security"
                label="Encryption"
                value={value.email.security}
                onChange={(security) =>
                  setEmail({
                    security,
                    // The port belongs to the choice, unless somebody entered one of their own.
                    port:
                      value.email.port === PORTS[value.email.security] ? PORTS[security] : value.email.port,
                  })
                }
                options={[
                  { value: 'starttls', label: 'STARTTLS (usually port 587)' },
                  { value: 'tls', label: 'TLS from the start (usually port 465)' },
                  { value: 'none', label: 'None. Only for a mail server on this machine' },
                ]}
              />
              <div className="grid gap-5 sm:grid-cols-2">
                <TextField
                  name="email.username"
                  label="Username"
                  optional
                  value={value.email.username}
                  onChange={(username) => setEmail({ username })}
                />
                <SecretField
                  name="email.password"
                  label="Password"
                  optional
                  autoComplete="new-password"
                  placeholder={hasPassword ? 'Saved. Type to replace it' : ''}
                  value={value.email.password ?? ''}
                  onChange={(password) => setEmail({ password: password || undefined })}
                />
              </div>
            </>
          )}
        </div>
        <div className="panel grid gap-5 p-5 sm:p-6">
          <CheckField
            label="By Slack, Discord or a webhook"
            checked={value.webhook.enabled}
            onChange={(enabled) => setWebhook({ enabled })}
            hint="In a channel of your team, or to a program of your own."
          />
          {value.webhook.enabled && (
            <>
              <SelectField
                name="webhook.style"
                label="Service"
                value={value.webhook.style}
                onChange={(style) => setWebhook({ style })}
                options={[
                  { value: 'slack', label: 'Slack, or one that works the same way (Mattermost)' },
                  { value: 'discord', label: 'Discord' },
                  { value: 'json', label: 'Something else (n8n, Make, my own program)' },
                ]}
              />
              <SecretField
                name="webhook.url"
                label="Webhook address"
                placeholder={
                  saved.webhook.hasUrl ? `Saved (${saved.webhook.hostname}). Type to replace it` : 'https://…'
                }
                value={value.webhook.url ?? ''}
                onChange={(url) => setWebhook({ url: url.trim() || undefined })}
                hint="Treat it like a password: whoever has it can send messages in your name."
              />
            </>
          )}
        </div>
        {on && (
          <CheckField
            label="Also send a message after every good backup"
            checked={value.onSuccess}
            onChange={(onSuccess) => set({ onSuccess })}
          />
        )}
        {result === 'sent' && (
          <Notice state="good" role="status" title="The test message was sent">
            <p>Look whether it arrived. If it did, save these settings.</p>
          </Notice>
        )}
        {result && result !== 'sent' && <Problem error={result} />}
      </Form>
      <LeaveGuard dirty={form.dirty} />
    </>
  )
}
