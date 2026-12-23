import { useEffect, useState } from 'react'
import { api, onPasswordNeeded } from '../lib/api.ts'
import { Button } from './button.tsx'
import { Dialog } from './dialog.tsx'
import { Form, SecretField, useForm } from './form.tsx'

/**
 * Asks for the password again before something sensitive, so that an unlocked
 * screen is not enough. The request that needed it continues afterwards.
 */
export function PasswordDialog() {
  const [answer, setAnswer] = useState<((confirmed: boolean) => void) | null>(null)
  useEffect(() => onPasswordNeeded(() => new Promise((resolve) => setAnswer(() => resolve))), [])
  if (!answer) return null
  const close = (confirmed: boolean) => {
    setAnswer(null)
    answer(confirmed)
  }
  return <Ask onDone={close} />
}

function Ask({ onDone }: { onDone: (confirmed: boolean) => void }) {
  const form = useForm(
    { password: '' },
    ({ password }) => api('POST', '/confirm-password', { password }),
    () => onDone(true),
  )
  return (
    <Dialog title="Enter your password" onClose={() => onDone(false)}>
      <p className="mb-5">
        This is a sensitive action, so the app makes sure that it is you. It asks once every few minutes at
        most.
      </p>
      <Form form={form} action="Continue" cancel={<Button onClick={() => onDone(false)}>Cancel</Button>}>
        <SecretField
          name="password"
          label="Password"
          autoComplete="current-password"
          autoFocus
          value={form.value.password}
          onChange={(password) => form.set({ password })}
        />
      </Form>
    </Dialog>
  )
}
