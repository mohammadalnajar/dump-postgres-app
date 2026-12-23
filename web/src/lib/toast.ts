import { useSyncExternalStore } from 'react'

export interface Toast {
  id: number
  text: string
  state: 'good' | 'warn' | 'bad'
  /** Page of the app with more about it. */
  link?: { to: string; label: string }
}

let toasts: Toast[] = []
let nextId = 1
const listeners = new Set<() => void>()

const change = (next: Toast[]) => {
  toasts = next
  for (const listener of listeners) listener()
}

/** Shows a short message at the edge of the screen. Problems stay longer, because they take longer to read. */
export function toast(message: Omit<Toast, 'id'> | string): void {
  const id = nextId++
  const item: Toast = typeof message === 'string' ? { id, text: message, state: 'good' } : { ...message, id }
  change([...toasts.slice(-2), item])
  setTimeout(() => dismiss(id), item.state === 'good' ? 6000 : 15_000)
}

export const dismiss = (id: number): void => {
  if (toasts.some((item) => item.id === id)) change(toasts.filter((item) => item.id !== id))
}

export const useToasts = (): Toast[] =>
  useSyncExternalStore(
    (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    () => toasts,
  )
