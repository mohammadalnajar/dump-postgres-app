import { X } from 'lucide-react'
import { Link } from 'react-router'
import { dismiss, useToasts } from '../lib/toast.ts'
import { IconButton } from './button.tsx'
import { StateIcon } from './state.tsx'

/** Short messages in a corner. They never take the focus, and a screen reader reads them when it is quiet. */
export function Toasts() {
  const toasts = useToasts()
  return (
    <div
      role="status"
      className="pointer-events-none fixed inset-x-4 bottom-20 z-30 flex flex-col items-end gap-2 lg:bottom-6"
    >
      {toasts.map((item) => (
        <div
          key={item.id}
          className="panel pointer-events-auto flex w-full max-w-md items-center gap-3 py-1.5 pr-1.5 pl-4 shadow-lg"
        >
          <StateIcon state={item.state} />
          <p className="min-w-0 flex-1 py-1.5 break-words">
            {item.text}{' '}
            {item.link && (
              <Link to={item.link.to} className="link font-semibold" onClick={() => dismiss(item.id)}>
                {item.link.label}
              </Link>
            )}
          </p>
          <IconButton icon={X} label="Close this message" onClick={() => dismiss(item.id)} />
        </div>
      ))}
    </div>
  )
}
