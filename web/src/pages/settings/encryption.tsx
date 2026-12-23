import { useQuery } from '@tanstack/react-query'
import { Download, KeyRound } from 'lucide-react'
import { useState } from 'react'
import type { EncryptionSettings } from '../../../../shared/types.ts'
import { type ApiError, api, toApiError } from '../../lib/api.ts'
import { type AllSettings, queries, queryClient } from '../../lib/queries.ts'
import { settings } from '../../lib/settings.ts'
import { toast } from '../../lib/toast.ts'
import { Code } from '../../ui/bits.tsx'
import { Button } from '../../ui/button.tsx'
import { Confirm, Dialog } from '../../ui/dialog.tsx'
import { Form, More, SecretField, useForm } from '../../ui/form.tsx'
import { Load, Page, Problem } from '../../ui/page.tsx'
import { Notice } from '../../ui/state.tsx'
import { BACK } from './settings.tsx'

interface Key {
  identity: string
  recipient: string
}

const keep = (encryption: EncryptionSettings) => {
  queryClient.setQueryData<AllSettings>(queries.settings.queryKey, (old) => old && { ...old, encryption })
  void queryClient.invalidateQueries(queries.overview)
}

export function EncryptionPage() {
  const saved = useQuery(queries.settings)
  return (
    <Page
      narrow
      title="Encryption"
      lead="A stolen backup file is then useless, even when it is taken from your off-site storage."
      back={BACK}
    >
      <Load query={saved}>{({ encryption }) => <Content encryption={encryption} />}</Load>
    </Page>
  )
}

function Content({ encryption }: { encryption: EncryptionSettings }) {
  const [open, setOpen] = useState<'off' | null>(null)
  const [key, setKey] = useState<Key | null>(null)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<ApiError | null>(null)
  const attempt = async (work: () => Promise<void>) => {
    setBusy(true)
    setProblem(null)
    try {
      await work()
    } catch (error) {
      const found = toApiError(error)
      // Closing the password dialog is an answer, not a problem.
      if (found.code !== 'confirm-password') setProblem(found)
    } finally {
      setBusy(false)
    }
  }
  const showKey = async () => setKey(await api<Key>('POST', '/settings/encryption/key'))
  const switchOn = () =>
    attempt(async () => {
      keep(await api<EncryptionSettings>('PUT', '/settings/encryption', { enabled: true }))
      await showKey()
    })
  return (
    <div className="grid gap-6">
      {!encryption.enabled ? (
        <Notice
          state="none"
          title="New backups are not encrypted"
          action={
            <Button look="primary" busy={busy} onClick={switchOn}>
              Switch on
            </Button>
          }
        >
          <p>
            You get a recovery key. Keep it somewhere else than on this server: if the server is ever gone,
            that key is the only way to open your backups.
          </p>
        </Notice>
      ) : (
        <Notice
          state={encryption.keySaved ? 'good' : 'warn'}
          title={encryption.keySaved ? 'New backups are encrypted' : 'Save the recovery key now'}
        >
          <p>
            {encryption.keySaved
              ? 'Restoring and downloading works as always, because this server has the key. Older backups stay as they are.'
              : 'New backups are encrypted. If this server breaks before you have saved the key somewhere else, they are lost.'}
          </p>
        </Notice>
      )}
      {problem && <Problem error={problem} />}
      {encryption.recipient && (
        <div className="flex flex-wrap gap-2">
          <Button
            look={encryption.enabled && !encryption.keySaved ? 'primary' : 'secondary'}
            icon={KeyRound}
            busy={busy}
            onClick={() => attempt(showKey)}
          >
            Show the recovery key
          </Button>
          {encryption.enabled && <Button onClick={() => setOpen('off')}>Switch off</Button>}
        </div>
      )}
      <More label="Use a recovery key from another server">
        <AddKey />
      </More>
      {key && <KeyDialog value={key} onClose={() => setKey(null)} />}
      {open === 'off' && (
        <Confirm
          title="Stop encrypting new backups?"
          action="Switch off"
          onClose={() => setOpen(null)}
          onConfirm={async () => {
            keep(await api<EncryptionSettings>('PUT', '/settings/encryption', { enabled: false }))
          }}
        >
          <p>Backups that are encrypted now stay encrypted. You still need the recovery key for them.</p>
        </Confirm>
      )}
    </div>
  )
}

function KeyDialog({ value, onClose }: { value: Key; onClose: () => void }) {
  const [busy, setBusy] = useState(false)
  const download = () => {
    const text = `# Recovery key for the backups of ${settings.title}\n# Open a backup with: age --decrypt --identity recovery-key.txt --output backup.dump backup.dump.age\n# public key: ${value.recipient.slice(0, 40)}…\n${value.identity}\n`
    const link = document.createElement('a')
    link.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }))
    link.download = 'recovery-key.txt'
    link.click()
    URL.revokeObjectURL(link.href)
  }
  return (
    <Dialog title="Your recovery key" onClose={onClose}>
      <div className="grid gap-4">
        <p>
          Whoever has this key can read your backups. Put it in your password manager, or print it. Do not
          keep it only on this server: you need it when the server is gone.
        </p>
        <Code text={value.identity} label="Copy the recovery key" />
        <div className="flex flex-wrap gap-2">
          <Button icon={Download} onClick={download}>
            Download as a file
          </Button>
          <Button
            look="primary"
            busy={busy}
            onClick={async () => {
              setBusy(true)
              keep(await api<EncryptionSettings>('POST', '/settings/encryption/saved'))
              toast('Good. Keep that key safe.')
              onClose()
            }}
          >
            I have saved it
          </Button>
        </div>
      </div>
    </Dialog>
  )
}

/** For a new server that has to open the backups of a lost one. */
function AddKey() {
  const form = useForm(
    { key: '' },
    (value) => api<EncryptionSettings>('PUT', '/settings/encryption/key', value),
    (encryption) => {
      keep(encryption)
      form.set({ key: '' })
      form.dirty.current = false
      toast('The key was added. Backups that were made with it can be opened now.')
    },
  )
  return (
    <Form form={form} action="Add key">
      <SecretField
        name="key"
        label="Recovery key"
        placeholder="AGE-SECRET-KEY-…"
        value={form.value.key}
        onChange={(key) => form.set({ key })}
        hint="This server can then open the backups that were encrypted with it, and uses it for new ones too. Keys that are here already stay."
      />
    </Form>
  )
}
