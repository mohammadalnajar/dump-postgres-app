import { X } from 'lucide-react'
import { type ReactNode, useId, useLayoutEffect, useRef, useState } from 'react'
import { type ApiError, toApiError } from '../lib/api.ts'
import { Button, IconButton, type Look } from './button.tsx'
import { Problem } from './page.tsx'

/** The browser's own dialog: it keeps the focus inside and closes with Escape by itself. */
export function Dialog({
  title,
  onClose,
  children,
}: {
  title: string
  onClose: () => void
  children: ReactNode
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const id = useId()
  const pressedOutside = useRef(false)
  // A layout effect, because closing gives the focus back to the button that opened the
  // dialog, and that only works while the dialog is still part of the page.
  useLayoutEffect(() => {
    const dialog = ref.current
    dialog?.showModal()
    // That puts the focus on the first button. React's autoFocus came too early: the dialog was still closed.
    dialog?.querySelector<HTMLElement>('[data-autofocus]')?.focus()
    return () => dialog?.close()
  }, [])
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: Escape is handled by the browser
    <dialog
      ref={ref}
      aria-labelledby={id}
      className="panel m-auto max-h-[calc(100dvh-2rem)] w-[min(34rem,calc(100vw-2rem))] overflow-y-auto overscroll-contain"
      onCancel={(event) => {
        event.preventDefault()
        onClose()
      }}
      // Only a press that starts and ends outside counts, or selecting text could close the dialog.
      onPointerDown={(event) => (pressedOutside.current = event.target === ref.current)}
      onClick={(event) => {
        if (event.target === ref.current && pressedOutside.current) onClose()
      }}
    >
      <div className="p-5 sm:p-6">
        <div className="-mt-1 -mr-2 mb-3 flex items-start justify-between gap-3">
          <h2 id={id} className="mt-2 text-xl/7">
            {title}
          </h2>
          <IconButton icon={X} label="Close" onClick={onClose} />
        </div>
        {children}
      </div>
    </dialog>
  )
}

/** Asks before something is done that cannot be undone. */
export function Confirm({
  title,
  children,
  action,
  dismiss = 'Cancel',
  look = 'danger',
  onConfirm,
  onClose,
}: {
  title: string
  children?: ReactNode
  /** Says what will happen: "Delete backup", not "OK". */
  action: string
  /** The way out. "Cancel" is the wrong word when the question is whether to stop something. */
  dismiss?: string
  look?: Look
  onConfirm: () => Promise<unknown> | undefined
  onClose: () => void
}) {
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<ApiError | null>(null)
  const confirm = async () => {
    setBusy(true)
    setProblem(null)
    try {
      await onConfirm()
      onClose()
    } catch (error) {
      setProblem(toApiError(error))
      setBusy(false)
    }
  }
  return (
    <Dialog title={title} onClose={onClose}>
      <div className="grid gap-4">
        {children}
        {problem && <Problem error={problem} />}
        <div className="mt-2 flex flex-wrap justify-end gap-2">
          <Button onClick={onClose}>{dismiss}</Button>
          <Button look={look} busy={busy} onClick={confirm}>
            {action}
          </Button>
        </div>
      </div>
    </Dialog>
  )
}
