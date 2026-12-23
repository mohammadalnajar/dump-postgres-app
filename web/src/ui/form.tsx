import { Eye, EyeOff } from 'lucide-react'
import {
  createContext,
  type FormEvent,
  type InputHTMLAttributes,
  type ReactNode,
  type RefObject,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react'
import { useBlocker } from 'react-router'
import { type ApiError, toApiError } from '../lib/api.ts'
import { Button, type Look } from './button.tsx'
import { Dialog } from './dialog.tsx'
import { Problem } from './page.tsx'
import { Select } from './select.tsx'
import { Notice } from './state.tsx'

/**
 * The state of a form. The server checks every value and says which field is
 * wrong, so the rules exist only once. The message then appears at that field.
 */
export interface FormState<T> {
  value: T
  set: (changes: Partial<T>) => void
  problem: ApiError | null
  busy: boolean
  /** True when something was typed that is not saved. A ref, because leaving after saving happens at once. */
  dirty: RefObject<boolean>
  submit: () => Promise<void>
}

export function useForm<T extends object, R>(
  initial: T,
  save: (value: T) => Promise<R>,
  onSaved?: (result: R) => void,
): FormState<T> {
  const [value, setValue] = useState(initial)
  const [problem, setProblem] = useState<ApiError | null>(null)
  const [busy, setBusy] = useState(false)
  const dirty = useRef(false)
  return {
    value,
    problem,
    busy,
    dirty,
    set: (changes) => {
      setValue((old) => ({ ...old, ...changes }))
      dirty.current = true
    },
    submit: async () => {
      if (busy) return
      setBusy(true)
      setProblem(null)
      try {
        const result = await save(value)
        dirty.current = false
        onSaved?.(result)
      } catch (error) {
        setProblem(toApiError(error))
      } finally {
        setBusy(false)
      }
    },
  }
}

interface FormContextValue {
  problem: ApiError | null
  shown: Set<string>
}
const FormContext = createContext<FormContextValue>({ problem: null, shown: new Set() })

/** An error in one item of a list, such as "email.to.1", belongs to the field "email.to". */
const belongsTo = (field: string, error: string) => error === field || error.startsWith(`${field}.`)

export function Form<T>({
  form,
  children,
  action,
  look = 'primary',
  cancel,
}: {
  form: FormState<T>
  children: ReactNode
  /** The text of the button. */
  action: string
  look?: Look
  /** Another button or link next to it. */
  cancel?: ReactNode
}) {
  const ref = useRef<HTMLFormElement>(null)
  const shown = useRef(new Set<string>())
  const { problem } = form
  useEffect(() => {
    if (!problem) return
    const first = ref.current?.querySelector<HTMLElement>('[aria-invalid="true"]')
    first?.closest('details')?.setAttribute('open', '')
    first?.focus()
  }, [problem])
  const errors = Object.entries(problem?.fields ?? {})
  const allShown =
    errors.length > 0 &&
    errors.every(([error]) => [...shown.current].some((field) => belongsTo(field, error)))
  return (
    <FormContext value={{ problem, shown: shown.current }}>
      <form
        ref={ref}
        noValidate
        onSubmit={(event: FormEvent) => {
          event.preventDefault()
          event.stopPropagation()
          void form.submit()
        }}
        className="grid gap-5"
      >
        {children}
        {problem &&
          (!allShown ? (
            <Problem error={problem} />
          ) : shown.current.size === 1 ? (
            // The message is right above. It is only repeated for people who listen to the page.
            <p role="alert" className="sr-only">
              {errors[0]?.[1]}
            </p>
          ) : (
            <Notice state="bad" role="alert">
              {errors.length === 1
                ? 'One field needs another look.'
                : `${errors.length} fields need another look.`}
            </Notice>
          ))}
        <div className="flex flex-wrap gap-2">
          <Button type="submit" look={look} busy={form.busy}>
            {action}
          </Button>
          {cancel}
        </div>
      </form>
    </FormContext>
  )
}

interface FrameProps {
  /** The name of the field in the request, such as "email.host". Errors are found by it. */
  name: string
  label: string
  hint?: ReactNode
  optional?: boolean
  className?: string
}

interface ControlProps {
  id: string
  name: string
  'aria-describedby'?: string
  'aria-invalid'?: true
}

/** Label, explanation and error around any control. */
function Frame({
  name,
  label,
  hint,
  optional,
  className = '',
  children,
}: FrameProps & { children: (props: ControlProps) => ReactNode }) {
  const id = useId()
  const { problem, shown } = useContext(FormContext)
  useEffect(() => {
    shown.add(name)
    return () => {
      shown.delete(name)
    }
  }, [name, shown])
  const error = Object.entries(problem?.fields ?? {}).find(([field]) => belongsTo(name, field))?.[1]
  const describedBy = [hint && `${id}-hint`, error && `${id}-error`].filter(Boolean).join(' ')
  return (
    <div className={className}>
      <label htmlFor={id} className="mb-1 block font-semibold">
        {label}
        {optional && <span className="font-normal text-muted"> (optional)</span>}
      </label>
      {children({
        id,
        name,
        'aria-describedby': describedBy || undefined,
        'aria-invalid': error ? true : undefined,
      })}
      {hint && (
        <div id={`${id}-hint`} className="mt-1 text-[0.9375rem]/snug text-muted">
          {hint}
        </div>
      )}
      {error && (
        <p id={`${id}-error`} className="mt-1 font-semibold text-bad">
          {error}
        </p>
      )}
    </div>
  )
}

type InputProps = Omit<InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange' | 'name' | 'className'>

export function TextField({
  value,
  onChange,
  mono,
  name,
  label,
  hint,
  optional,
  className,
  ...input
}: FrameProps & InputProps & { value: string; onChange: (value: string) => void; mono?: boolean }) {
  return (
    <Frame {...{ name, label, hint, optional, className }}>
      {(props) => (
        <input
          {...props}
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          {...input}
          className={`control ${mono ? 'font-mono' : ''}`}
          value={value}
          onChange={(event) => onChange(event.target.value)}
        />
      )}
    </Frame>
  )
}

export function NumberField({
  value,
  onChange,
  unit,
  name,
  label,
  hint,
  className,
  ...input
}: FrameProps & InputProps & { value: number; onChange: (value: number) => void; unit?: string }) {
  // The text is kept as it was typed: an empty field is not a zero.
  const [text, setText] = useState(String(value))
  const [last, setLast] = useState(value)
  if (value !== last) {
    setLast(value)
    if (!Number.isNaN(value) && Number(text) !== value) setText(String(value))
  }
  return (
    <Frame {...{ name, label, hint, className }}>
      {(props) => (
        <span className="flex items-center gap-2">
          <input
            {...props}
            {...input}
            inputMode="numeric"
            autoComplete="off"
            className="control max-w-28 tabular-nums"
            value={text}
            onChange={(event) => {
              setText(event.target.value)
              const next = event.target.value.trim() === '' ? Number.NaN : Number(event.target.value)
              setLast(next)
              onChange(next)
            }}
          />
          {unit && <span className="text-muted">{unit}</span>}
        </span>
      )}
    </Frame>
  )
}

export function SecretField({
  value,
  onChange,
  name,
  label,
  hint,
  optional,
  className,
  autoComplete = 'off',
  autoFocus,
  placeholder,
}: FrameProps & {
  value: string
  onChange: (value: string) => void
  autoComplete?: string
  autoFocus?: boolean
  placeholder?: string
}) {
  const [visible, setVisible] = useState(false)
  const Icon = visible ? EyeOff : Eye
  return (
    <Frame {...{ name, label, hint, optional, className }}>
      {(props) => (
        <span className="relative block">
          <input
            {...props}
            type={visible ? 'text' : 'password'}
            autoComplete={autoComplete}
            // biome-ignore lint/a11y/noAutofocus: only used where a page or dialog has one purpose
            autoFocus={autoFocus}
            data-autofocus={autoFocus || undefined}
            autoCapitalize="none"
            spellCheck={false}
            placeholder={placeholder}
            className="control pr-12 font-mono placeholder:font-sans"
            value={value}
            onChange={(event) => onChange(event.target.value)}
          />
          <button
            type="button"
            aria-label={visible ? `Hide ${label.toLowerCase()}` : `Show ${label.toLowerCase()}`}
            aria-pressed={visible}
            className="absolute inset-y-0 right-0 flex w-11 items-center justify-center rounded-lg text-muted hover:text-ink"
            onClick={() => setVisible(!visible)}
          >
            <Icon aria-hidden className="size-5" />
          </button>
        </span>
      )}
    </Frame>
  )
}

export function AreaField({
  value,
  onChange,
  name,
  label,
  hint,
  optional,
  className,
  mono,
  rows = 4,
  autoFocus,
  placeholder,
}: FrameProps & {
  value: string
  onChange: (value: string) => void
  mono?: boolean
  rows?: number
  /** Only in a dialog, where this is the one thing to fill in. */
  autoFocus?: boolean
  placeholder?: string
}) {
  return (
    <Frame {...{ name, label, hint, optional, className }}>
      {(props) => (
        <textarea
          {...props}
          rows={rows}
          data-autofocus={autoFocus || undefined}
          spellCheck={!mono}
          autoComplete="off"
          placeholder={placeholder}
          className={`control resize-y ${mono ? 'font-mono text-sm' : ''}`}
          value={value}
          onChange={(event) => onChange(event.target.value)}
        />
      )}
    </Frame>
  )
}

export function SelectField<T extends string | number>({
  value,
  onChange,
  options,
  name,
  label,
  hint,
  className,
}: FrameProps & {
  value: T
  onChange: (value: T) => void
  options: readonly { value: T; label: string }[]
}) {
  return (
    <Frame {...{ name, label, hint, className }}>
      {(props) => (
        <Select
          {...props}
          value={value}
          onChange={(event) => {
            const chosen = options.find((option) => String(option.value) === event.target.value)
            if (chosen) onChange(chosen.value)
          }}
        >
          {options.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </Select>
      )}
    </Frame>
  )
}

/** A checkbox with its explanation. The whole text can be pressed. */
export function CheckField({
  checked,
  onChange,
  label,
  hint,
  disabled,
  name,
}: {
  checked: boolean
  onChange: (checked: boolean) => void
  label: string
  hint?: ReactNode
  disabled?: boolean
  name?: string
}) {
  const id = useId()
  return (
    <div className="flex gap-3">
      <input
        id={id}
        name={name}
        type="checkbox"
        className="mt-0.5"
        aria-describedby={hint ? `${id}-hint` : undefined}
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
      />
      <div className="min-w-0">
        <label htmlFor={id} className={`block font-semibold ${disabled ? 'text-muted' : ''}`}>
          {label}
        </label>
        {hint && (
          <div id={`${id}-hint`} className="text-[0.9375rem]/snug text-muted">
            {hint}
          </div>
        )}
      </div>
    </div>
  )
}

export interface Choice<T> {
  value: T
  label: string
  hint?: ReactNode
}

/** A few options that are all visible, each with an explanation. */
export function ChoiceField<T extends string>({
  label,
  name,
  value,
  onChange,
  choices,
  columns,
}: {
  label: string
  name: string
  value: T
  onChange: (value: T) => void
  choices: readonly Choice<T>[]
  columns?: 2 | 3
}) {
  const id = useId()
  return (
    <fieldset>
      <legend className="mb-1.5 font-semibold">{label}</legend>
      <div
        className={`grid gap-2 ${columns === 3 ? 'sm:grid-cols-3' : columns === 2 ? 'sm:grid-cols-2' : ''}`}
      >
        {choices.map((choice) => (
          <label
            key={choice.value}
            className="flex min-h-11 cursor-pointer gap-3 rounded-lg border border-edge bg-surface p-3 has-checked:border-ink has-checked:bg-sunken has-checked:shadow-[inset_0_0_0_1px_var(--ink)] has-focus-visible:outline-3 has-focus-visible:outline-offset-2 has-focus-visible:outline-live-fill"
          >
            <input
              type="radio"
              name={`${id}-${name}`}
              className="mt-0.5 focus-visible:outline-none"
              checked={choice.value === value}
              onChange={() => onChange(choice.value)}
            />
            <span className="min-w-0">
              <span className="block font-semibold">{choice.label}</span>
              {choice.hint && <span className="block text-[0.9375rem]/snug text-muted">{choice.hint}</span>}
            </span>
          </label>
        ))}
      </div>
    </fieldset>
  )
}

/** Asks before a page with unsaved changes is left. */
export function LeaveGuard({ dirty }: { dirty: RefObject<boolean> }) {
  const blocker = useBlocker(
    ({ currentLocation, nextLocation }) =>
      dirty.current && currentLocation.pathname !== nextLocation.pathname,
  )
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      if (dirty.current) event.preventDefault()
    }
    addEventListener('beforeunload', warn)
    return () => removeEventListener('beforeunload', warn)
  }, [dirty])
  if (blocker.state !== 'blocked') return null
  return (
    <Dialog title="Leave without saving?" onClose={blocker.reset}>
      <p>What you changed on this page is not saved yet.</p>
      <div className="mt-6 flex flex-wrap justify-end gap-2">
        <Button onClick={blocker.reset}>Stay here</Button>
        <Button look="danger" onClick={blocker.proceed}>
          Leave
        </Button>
      </div>
    </Dialog>
  )
}

/** Optional parts of a form, closed until somebody needs them. */
export function More({
  label,
  children,
  open = false,
}: {
  label: string
  children: ReactNode
  open?: boolean
}) {
  return (
    <details className="group panel" open={open}>
      <summary className="flex min-h-12 items-center justify-between gap-3 rounded-xl px-4 py-2 font-semibold hover:bg-sunken">
        {label}
        <span
          aria-hidden
          className="size-2.5 rotate-45 border-r-2 border-b-2 border-muted transition-transform group-open:-rotate-135"
        />
      </summary>
      <div className="grid gap-5 border-t border-line p-4">{children}</div>
    </details>
  )
}
