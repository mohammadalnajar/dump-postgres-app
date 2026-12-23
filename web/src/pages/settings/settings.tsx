import { useQuery } from '@tanstack/react-query'
import { Bell, ChevronRight, CloudUpload, Info, KeyRound, type LucideIcon, UserRound } from 'lucide-react'
import { Link } from 'react-router'
import { plural } from '../../../../shared/format.ts'
import type { SessionInfo } from '../../../../shared/types.ts'
import { type AllSettings, queries } from '../../lib/queries.ts'
import { type Theme, useTheme } from '../../lib/theme.ts'
import { ChoiceField } from '../../ui/form.tsx'
import { Load, Page, Section } from '../../ui/page.tsx'

export const STYLE_NAMES = { slack: 'Slack', discord: 'Discord', json: 'a webhook' }
export const BACK = { to: '/settings', label: 'Settings' }

export function SettingsPage() {
  const saved = useQuery(queries.settings)
  const session = useQuery(queries.session)
  const [theme, setTheme] = useTheme()
  return (
    <Page narrow title="Settings">
      <Load query={saved}>
        {(data) => (
          <ul className="panel divide-y divide-line">
            {topics(data, session.data).map(({ to, label, state, icon: Icon }) => (
              <li key={to}>
                <Link
                  to={to}
                  className="flex items-center gap-4 px-4 py-3.5 no-underline first:rounded-t-xl last:rounded-b-xl hover:bg-sunken/60"
                >
                  <Icon aria-hidden className="size-5 shrink-0 text-muted" />
                  <span className="min-w-0 flex-1">
                    <span className="block font-semibold">{label}</span>
                    <span className="block break-words text-muted">{state}</span>
                  </span>
                  <ChevronRight aria-hidden className="size-5 shrink-0 text-muted" />
                </Link>
              </li>
            ))}
          </ul>
        )}
      </Load>
      <Section title="This device">
        <ChoiceField<Theme>
          name="theme"
          label="Colours"
          value={theme}
          onChange={setTheme}
          choices={[
            { value: 'system', label: 'Like the device' },
            { value: 'light', label: 'Light' },
            { value: 'dark', label: 'Dark' },
          ]}
          columns={3}
        />
      </Section>
    </Page>
  )
}

function topics(
  { notifications, offsite, encryption }: AllSettings,
  session: SessionInfo | undefined,
): { to: string; label: string; state: string; icon: LucideIcon }[] {
  const { email, webhook } = notifications
  const ways = [
    email.enabled && `e-mail to ${plural(email.to.length, 'address', 'addresses')}`,
    webhook.enabled && STYLE_NAMES[webhook.style],
  ].filter((way) => way !== false)
  return [
    {
      to: '/settings/notifications',
      label: 'Notifications',
      state: ways.length > 0 ? `By ${ways.join(' and ')}` : 'Off. Nobody hears it when a backup fails.',
      icon: Bell,
    },
    {
      to: '/settings/offsite',
      label: 'Off-site copies',
      state: offsite.enabled ? `On, to ${offsite.bucket}` : 'Off. All backups are on this server.',
      icon: CloudUpload,
    },
    {
      to: '/settings/encryption',
      label: 'Encryption',
      state: !encryption.enabled
        ? 'Off. Whoever gets a file can read it.'
        : encryption.keySaved
          ? 'On'
          : 'On, but the recovery key is not saved yet',
      icon: KeyRound,
    },
    {
      to: '/settings/account',
      label: 'Account and sign-in',
      state: session?.user?.twoFactor
        ? 'Two-factor sign-in is on'
        : 'Password only. Two-factor sign-in is off.',
      icon: UserRound,
    },
    {
      to: '/settings/about',
      label: 'About this installation',
      state: 'Versions, folders and disk',
      icon: Info,
    },
  ]
}
