import { useQueryClient } from '@tanstack/react-query'
import { type ReactNode, useEffect, useState } from 'react'
import { useSearchParams } from 'react-router'
import { api } from '../lib/api.ts'
import { queries } from '../lib/queries.ts'
import { settings } from '../lib/settings.ts'
import { Button } from '../ui/button.tsx'
import { Form, SecretField, TextField, useForm } from '../ui/form.tsx'
import { Logo } from '../ui/logo.tsx'

function Door({ title, lead, children }: { title: string; lead?: ReactNode; children: ReactNode }) {
  useEffect(() => {
    document.title = `${title} – ${settings.title}`
  }, [title])
  return (
    <main className="mx-auto flex min-h-dvh w-full max-w-md flex-col justify-center px-4 py-10">
      <p className="mb-6 flex items-center gap-2.5 px-1 font-semibold">
        <Logo />
        {settings.title}
      </p>
      <div className="panel p-5 sm:p-7">
        <h1 className="text-2xl/8">{title}</h1>
        {lead && <div className="mt-1.5 text-muted">{lead}</div>}
        <div className="mt-6">{children}</div>
      </div>
    </main>
  )
}

/** Asks the server again who is signed in, which opens the next page. */
function useEnter() {
  const client = useQueryClient()
  return () => client.fetchQuery({ ...queries.session, staleTime: 0 })
}

export function SignInPage() {
  const enter = useEnter()
  const form = useForm({ username: '', password: '' }, (value) => api('POST', '/login', value), enter)
  return (
    <Door title="Sign in">
      <Form form={form} action="Sign in">
        <TextField
          name="username"
          label="Username"
          autoComplete="username"
          autoFocus
          value={form.value.username}
          onChange={(username) => form.set({ username })}
        />
        <SecretField
          name="password"
          label="Password"
          autoComplete="current-password"
          value={form.value.password}
          onChange={(password) => form.set({ password })}
        />
      </Form>
      <details className="mt-6 text-muted">
        <summary className="link inline-block rounded py-1">Forgot your password?</summary>
        <p className="mt-2">
          Set a new one on the server. The command is in the README, under “Forgot your password”. Your
          backups and settings stay as they are.
        </p>
      </details>
    </Door>
  )
}

export function SecondFactorPage() {
  const enter = useEnter()
  const [recovery, setRecovery] = useState(false)
  const form = useForm({ code: '' }, (value) => api('POST', '/login/2fa', value), enter)
  return (
    <Door
      title={recovery ? 'Enter a recovery code' : 'Enter your code'}
      lead={
        recovery
          ? 'Use one of the codes you saved when you switched on two-factor sign-in. Each works once.'
          : 'Open your authenticator app and enter the 6 digits it shows for this app.'
      }
    >
      <Form
        form={form}
        action="Sign in"
        cancel={
          <Button
            look="quiet"
            onClick={() => {
              setRecovery(!recovery)
              form.set({ code: '' })
            }}
          >
            {recovery ? 'Use the authenticator app' : 'Use a recovery code'}
          </Button>
        }
      >
        <TextField
          key={String(recovery)}
          name="code"
          label={recovery ? 'Recovery code' : 'Code'}
          mono
          autoFocus
          autoComplete="one-time-code"
          inputMode={recovery ? 'text' : 'numeric'}
          value={form.value.code}
          onChange={(code) => form.set({ code })}
        />
      </Form>
      <p className="mt-6">
        <button
          type="button"
          className="link rounded py-1 text-muted"
          onClick={async () => {
            await api('POST', '/logout')
            await enter()
          }}
        >
          Sign in as someone else
        </button>
      </p>
    </Door>
  )
}

export function SetupPage() {
  const enter = useEnter()
  const [params] = useSearchParams()
  const linkCode = params.get('code') ?? ''
  const form = useForm(
    { code: linkCode, username: 'admin', password: '' },
    (value) => api('POST', '/setup', value),
    enter,
  )
  return (
    <Door
      title="Create your account"
      lead="This is the only account. It protects your backups and the passwords of your databases."
    >
      <Form form={form} action="Create account">
        <TextField
          name="code"
          label="Setup code"
          mono
          autoFocus={!linkCode}
          value={form.value.code}
          onChange={(code) => form.set({ code })}
          hint="From the log of the app. It proves that this server is yours."
        />
        <TextField
          name="username"
          label="Username"
          autoComplete="username"
          autoFocus={!!linkCode}
          value={form.value.username}
          onChange={(username) => form.set({ username })}
        />
        <SecretField
          name="password"
          label="Password"
          autoComplete="new-password"
          value={form.value.password}
          onChange={(password) => form.set({ password })}
          hint="At least 12 characters. A few random words work well."
        />
      </Form>
    </Door>
  )
}
