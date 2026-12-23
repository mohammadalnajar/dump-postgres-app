import { useQuery } from '@tanstack/react-query'
import { Archive, History, House, LogOut, type LucideIcon, Settings } from 'lucide-react'
import { useEffect } from 'react'
import { Link, NavLink, Outlet, ScrollRestoration, useLocation, useRouteError } from 'react-router'
import { api, onSignedOut } from './lib/api.ts'
import { useLiveUpdates } from './lib/live.ts'
import { queries, queryClient } from './lib/queries.ts'
import { settings } from './lib/settings.ts'
import { SecondFactorPage, SetupPage, SignInPage } from './pages/sign-in.tsx'
import { Button } from './ui/button.tsx'
import { Logo } from './ui/logo.tsx'
import { Load, Problem } from './ui/page.tsx'
import { PasswordDialog } from './ui/password-dialog.tsx'
import { Toasts } from './ui/toasts.tsx'

/** Nothing of an earlier visitor may stay behind in the page. */
export function forgetEverything(): void {
  queryClient.setQueryData(queries.session.queryKey, { state: 'signed-out' })
  queryClient.removeQueries({ predicate: (query) => query.queryKey[0] !== 'session' })
}

/** Decides what someone gets to see: the first start, the sign-in, or the app. */
export function App() {
  const session = useQuery(queries.session)
  useEffect(() => onSignedOut(forgetEverything), [])
  return (
    <Load
      query={session}
      problem={(content) => <main className="mx-auto max-w-lg p-6 pt-16">{content}</main>}
    >
      {({ state }) =>
        state === 'signed-in' ? (
          <SignedIn />
        ) : state === 'setup' ? (
          <SetupPage />
        ) : state === 'second-factor' ? (
          <SecondFactorPage />
        ) : (
          <SignInPage />
        )
      }
    </Load>
  )
}

const MENU: { to: string; label: string; icon: LucideIcon }[] = [
  { to: '/', label: 'Overview', icon: House },
  { to: '/backups', label: 'Backups', icon: Archive },
  { to: '/activity', label: 'Activity', icon: History },
  { to: '/settings', label: 'Settings', icon: Settings },
]

/** The pages of a database belong to the overview, which lists them. */
const isPartOf = (path: string, menu: string) =>
  `${path}/`.startsWith(menu === '/' ? '/databases/' : `${menu}/`) || path === menu

function SignedIn() {
  useLiveUpdates()
  const { pathname } = useLocation()
  const { data: session } = useQuery(queries.session)
  const signOut = async () => {
    await api('POST', '/logout')
    forgetEverything()
  }
  return (
    <div className="lg:grid lg:min-h-dvh lg:grid-cols-[15rem_1fr]">
      <button
        type="button"
        className="sr-only z-40 rounded-lg bg-ink px-4 py-3 text-surface focus:not-sr-only focus:fixed focus:top-3 focus:left-3"
        onClick={() => document.getElementById('content')?.focus()}
      >
        Skip to the content
      </button>
      <header className="lg:border-r lg:border-line">
        <div className="flex items-center gap-2.5 px-4 pt-4 sm:px-6 lg:sticky lg:top-0 lg:h-dvh lg:flex-col lg:items-stretch lg:px-4 lg:py-6">
          <NavLink
            to="/"
            className="flex min-h-11 items-center gap-2.5 rounded-lg font-semibold no-underline lg:px-2"
          >
            <Logo />
            <span className="min-w-0">{settings.title}</span>
          </NavLink>
          <nav
            aria-label="Main menu"
            className="fixed inset-x-0 bottom-0 z-20 border-t border-line bg-surface pb-[env(safe-area-inset-bottom)] lg:static lg:mt-6 lg:border-0 lg:bg-transparent lg:pb-0"
          >
            <ul className="flex lg:flex-col lg:gap-1">
              {MENU.map(({ to, label, icon: Icon }) => (
                <li key={to} className="flex-1">
                  <Link
                    to={to}
                    aria-current={isPartOf(pathname, to) ? 'page' : undefined}
                    className="flex min-h-14 flex-col items-center justify-center gap-0.5 rounded-lg px-1 text-sm text-muted no-underline hover:text-ink lg:min-h-11 lg:flex-row lg:justify-start lg:gap-3 lg:px-3 lg:text-base lg:hover:bg-sunken aria-[current=page]:font-semibold aria-[current=page]:text-ink lg:aria-[current=page]:bg-sunken"
                  >
                    <Icon aria-hidden className="size-5" />
                    {label}
                  </Link>
                </li>
              ))}
            </ul>
          </nav>
          <div className="ml-auto flex items-center gap-2 lg:mt-auto lg:ml-0">
            <span className="hidden min-w-0 flex-1 truncate px-2 text-muted lg:block">
              {session?.user?.username}
            </span>
            <Button look="quiet" icon={LogOut} className="text-muted" onClick={signOut}>
              Sign out
            </Button>
          </div>
        </div>
      </header>
      <main
        id="content"
        tabIndex={-1}
        className="mx-auto w-full max-w-5xl min-w-0 px-4 pt-4 pb-28 sm:px-6 lg:px-10 lg:pt-10 lg:pb-16"
      >
        <Outlet />
      </main>
      <PasswordDialog />
      <Toasts />
      <ScrollRestoration />
    </div>
  )
}

/** Shown instead of a page that broke, so that nobody looks at an empty screen. */
export function Crashed({ inside = false }: { inside?: boolean }) {
  const error = useRouteError()
  const content = <Problem title="This page stopped working" error={error} retry={() => location.reload()} />
  return inside ? content : <main className="mx-auto max-w-lg p-6 pt-16">{content}</main>
}
