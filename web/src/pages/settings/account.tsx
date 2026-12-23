import { useQuery } from '@tanstack/react-query'
import { Download, LogOut } from 'lucide-react'
import { useMemo, useState } from 'react'
import { encode } from 'uqr'
import type { DeviceSession, SessionInfo } from '../../../../shared/types.ts'
import { type ApiError, api, toApiError } from '../../lib/api.ts'
import { describeDevice } from '../../lib/device.ts'
import { queries, queryClient } from '../../lib/queries.ts'
import { settings } from '../../lib/settings.ts'
import { toast } from '../../lib/toast.ts'
import { Ago, Code, CopyButton } from '../../ui/bits.tsx'
import { Button } from '../../ui/button.tsx'
import { Confirm, Dialog } from '../../ui/dialog.tsx'
import { Form, SecretField, TextField, useForm } from '../../ui/form.tsx'
import { Load, Page, Problem, Section } from '../../ui/page.tsx'
import { Notice } from '../../ui/state.tsx'
import { BACK } from './settings.tsx'

export function AccountPage() {
  const session = useQuery(queries.session)
  return (
    <Page
      narrow
      title="Account and sign-in"
      lead={session.data?.user && `You are signed in as ${session.data.user.username}.`}
      back={BACK}
    >
      {session.data?.user && <TwoFactor user={session.data.user} />}
      <ChangePassword username={session.data?.user?.username ?? ''} />
      <Devices />
    </Page>
  )
}

const refreshSession = () => queryClient.invalidateQueries(queries.session)

function TwoFactor({ user }: { user: NonNullable<SessionInfo['user']> }) {
  const [proposal, setProposal] = useState<{ secret: string; uri: string } | null>(null)
  const [codes, setCodes] = useState<string[] | null>(null)
  const [turningOff, setTurningOff] = useState(false)
  const [problem, setProblem] = useState<ApiError | null>(null)
  const attempt = async (work: () => Promise<void>) => {
    setProblem(null)
    try {
      await work()
    } catch (error) {
      const found = toApiError(error)
      if (found.code !== 'confirm-password') setProblem(found)
    }
  }
  const few = user.twoFactor && user.recoveryCodesLeft < 4
  return (
    <Section
      title="Two-factor sign-in"
      lead="A code from your phone, on top of the password. Then a leaked password is not enough to get in."
    >
      {user.twoFactor ? (
        <Notice state={few ? 'warn' : 'good'} title="Two-factor sign-in is on">
          <p>
            {user.recoveryCodesLeft} of 10 recovery codes are left.
            {few && ' Make new ones, or you may lock yourself out when you lose your phone.'}
          </p>
        </Notice>
      ) : (
        <Notice state="none" title="Two-factor sign-in is off">
          <p>You need an authenticator app, such as Aegis, 2FAS, Google Authenticator or 1Password.</p>
        </Notice>
      )}
      {problem && (
        <div className="mt-3">
          <Problem error={problem} />
        </div>
      )}
      <div className="mt-3 flex flex-wrap gap-2">
        {user.twoFactor ? (
          <>
            <Button
              onClick={() =>
                attempt(async () => {
                  setCodes(
                    (await api<{ recoveryCodes: string[] }>('POST', '/account/recovery-codes')).recoveryCodes,
                  )
                  await refreshSession()
                })
              }
            >
              Make new recovery codes
            </Button>
            <Button onClick={() => setTurningOff(true)}>Switch off</Button>
          </>
        ) : (
          <Button
            look="primary"
            onClick={() => attempt(async () => setProposal(await api('POST', '/account/totp')))}
          >
            Switch on
          </Button>
        )}
      </div>
      {proposal && (
        <SetUpDialog
          proposal={proposal}
          onClose={() => setProposal(null)}
          onDone={(recoveryCodes) => {
            setProposal(null)
            setCodes(recoveryCodes)
            void refreshSession()
          }}
        />
      )}
      {codes && <CodesDialog codes={codes} onClose={() => setCodes(null)} />}
      {turningOff && (
        <Confirm
          title="Switch off two-factor sign-in?"
          action="Switch off"
          onClose={() => setTurningOff(false)}
          onConfirm={async () => {
            await api('DELETE', '/account/totp')
            await refreshSession()
          }}
        >
          <p>After this only the password protects your backups. The recovery codes stop working.</p>
        </Confirm>
      )}
    </Section>
  )
}

function SetUpDialog({
  proposal,
  onClose,
  onDone,
}: {
  proposal: { secret: string; uri: string }
  onClose: () => void
  onDone: (recoveryCodes: string[]) => void
}) {
  const form = useForm(
    { code: '' },
    (value) => api<{ recoveryCodes: string[] }>('POST', '/account/totp/confirm', value),
    ({ recoveryCodes }) => onDone(recoveryCodes),
  )
  return (
    <Dialog title="Switch on two-factor sign-in" onClose={onClose}>
      <div className="grid gap-5">
        <div className="flex flex-wrap items-start gap-5">
          <QrCode text={proposal.uri} />
          <p className="min-w-0 flex-1 basis-52">Scan this code with your authenticator app.</p>
        </div>
        <details>
          <summary className="link inline-block rounded py-1">Scanning does not work?</summary>
          <p className="mt-1 mb-2">Enter this key in the app by hand:</p>
          <Code text={proposal.secret.replace(/(.{4})(?=.)/g, '$1 ')} label="Copy the key" />
        </details>
        <Form form={form} action="Switch on" cancel={<Button onClick={onClose}>Cancel</Button>}>
          <TextField
            name="code"
            label="Code from the app"
            mono
            inputMode="numeric"
            autoComplete="one-time-code"
            value={form.value.code}
            onChange={(code) => form.set({ code })}
            hint="The 6 digits that the app shows now. This proves that it works."
          />
        </Form>
      </div>
    </Dialog>
  )
}

/** Always dark on white, also in the dark theme: many scanners cannot read it the other way round. */
function QrCode({ text }: { text: string }) {
  const { size, path } = useMemo(() => {
    const code = encode(text, { ecc: 'M', border: 3 })
    const parts = code.data.flatMap((row, y) => row.map((dark, x) => (dark ? `M${x} ${y}h1v1h-1z` : '')))
    return { size: code.size, path: parts.join('') }
  }, [text])
  return (
    <svg
      viewBox={`0 0 ${size} ${size}`}
      role="img"
      aria-label="QR code for your authenticator app"
      className="size-48 shrink-0 rounded-lg"
      shapeRendering="crispEdges"
    >
      <rect width={size} height={size} fill="#fff" />
      <path d={path} fill="#000" />
    </svg>
  )
}

function CodesDialog({ codes, onClose }: { codes: string[]; onClose: () => void }) {
  const text = codes.join('\n')
  const download = () => {
    const link = document.createElement('a')
    link.href = URL.createObjectURL(
      new Blob([`Recovery codes for ${settings.title}. Each one works once.\n\n${text}\n`], {
        type: 'text/plain',
      }),
    )
    link.download = 'recovery-codes.txt'
    link.click()
    URL.revokeObjectURL(link.href)
  }
  return (
    <Dialog title="Save your recovery codes" onClose={onClose}>
      <div className="grid gap-4">
        <p>
          With one of these you can still sign in when you lose your phone. Each works once. They are shown
          only now, so save them in your password manager.
        </p>
        <div className="flex items-start gap-1 rounded-lg bg-sunken p-1 pl-4">
          <ul className="grid flex-1 grid-cols-1 gap-x-6 gap-y-1 py-2 font-mono sm:grid-cols-2">
            {codes.map((code) => (
              <li key={code}>{code}</li>
            ))}
          </ul>
          <CopyButton text={text} label="Copy all codes" />
        </div>
        <div className="flex flex-wrap gap-2">
          <Button icon={Download} onClick={download}>
            Download as a file
          </Button>
          <Button look="primary" onClick={onClose}>
            I have saved them
          </Button>
        </div>
      </div>
    </Dialog>
  )
}

function ChangePassword({ username }: { username: string }) {
  const form = useForm(
    { current: '', next: '' },
    (value) => api('PUT', '/account/password', value),
    () => {
      form.set({ current: '', next: '' })
      form.dirty.current = false
      void queryClient.invalidateQueries(queries.sessions)
      toast('The password was changed. All other devices are signed out.')
    },
  )
  return (
    <Section title="Password">
      <div className="panel p-5 sm:p-6">
        <Form form={form} action="Change password">
          {/* Tells a password manager which account this is about. */}
          <input type="text" autoComplete="username" value={username} readOnly hidden />
          <SecretField
            name="current"
            label="Current password"
            autoComplete="current-password"
            value={form.value.current}
            onChange={(current) => form.set({ current })}
          />
          <SecretField
            name="next"
            label="New password"
            autoComplete="new-password"
            value={form.value.next}
            onChange={(next) => form.set({ next })}
            hint="At least 12 characters. A few random words work well."
          />
        </Form>
      </div>
    </Section>
  )
}

function Devices() {
  const sessions = useQuery({ ...queries.sessions, staleTime: 0 })
  const [problem, setProblem] = useState<ApiError | null>(null)
  const signOut = async (path: string) => {
    setProblem(null)
    try {
      await api('DELETE', `/account/sessions${path}`)
      await queryClient.invalidateQueries(queries.sessions)
    } catch (error) {
      setProblem(toApiError(error))
    }
  }
  return (
    <Section title="Signed-in devices">
      <Load query={sessions}>
        {(list) => (
          <>
            <ul className="panel divide-y divide-line">
              {list.map((session) => (
                <Device key={session.id} session={session} onSignOut={() => signOut(`/${session.id}`)} />
              ))}
            </ul>
            {list.length > 1 && (
              <Button className="mt-3" icon={LogOut} onClick={() => signOut('')}>
                Sign out all other devices
              </Button>
            )}
          </>
        )}
      </Load>
      {problem && (
        <div className="mt-3">
          <Problem error={problem} />
        </div>
      )}
    </Section>
  )
}

function Device({ session, onSignOut }: { session: DeviceSession; onSignOut: () => void }) {
  const name = describeDevice(session.userAgent)
  return (
    <li className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-3">
      <div className="min-w-0">
        <p className="font-semibold">{name}</p>
        <p className="break-words text-muted">
          {session.current ? (
            'This device'
          ) : (
            <>
              Last used <Ago at={session.seenAt} />
            </>
          )}
          , from {session.ip}
        </p>
      </div>
      {!session.current && (
        <Button look="quiet" aria-label={`Sign out ${name}`} onClick={onSignOut}>
          Sign out
        </Button>
      )}
    </li>
  )
}
