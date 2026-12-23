import { createBrowserRouter, Navigate } from 'react-router'
import { App, Crashed } from './app.tsx'
import { settings } from './lib/settings.ts'
import { ActivityPage } from './pages/activity.tsx'
import { BackupPage } from './pages/backup.tsx'
import { BackupsPage } from './pages/backups.tsx'
import { DatabasePage } from './pages/database.tsx'
import { EditDatabasePage, NewDatabasePage } from './pages/database-form.tsx'
import { NotFoundPage } from './pages/not-found.tsx'
import { OverviewPage } from './pages/overview.tsx'
import { RestorePage } from './pages/restore.tsx'
import { RunPage } from './pages/run.tsx'
import { EditSchedulePage, NewSchedulePage } from './pages/schedule-form.tsx'
import { AboutPage } from './pages/settings/about.tsx'
import { AccountPage } from './pages/settings/account.tsx'
import { EncryptionPage } from './pages/settings/encryption.tsx'
import { NotificationsPage } from './pages/settings/notifications.tsx'
import { OffsitePage } from './pages/settings/offsite.tsx'
import { SettingsPage } from './pages/settings/settings.tsx'

export const router = createBrowserRouter(
  [
    {
      element: <App />,
      errorElement: <Crashed />,
      children: [
        {
          // A page that breaks leaves the menu in place.
          errorElement: <Crashed inside />,
          children: [
            { path: '/', element: <OverviewPage /> },
            { path: '/setup', element: <Navigate to="/" replace /> },
            { path: '/databases', element: <Navigate to="/" replace /> },
            { path: '/databases/new', element: <NewDatabasePage /> },
            { path: '/databases/:id', element: <DatabasePage /> },
            { path: '/databases/:id/edit', element: <EditDatabasePage /> },
            { path: '/databases/:id/schedules/new', element: <NewSchedulePage /> },
            { path: '/databases/:id/schedules/:scheduleId', element: <EditSchedulePage /> },
            { path: '/backups', element: <BackupsPage /> },
            { path: '/backups/:id', element: <BackupPage /> },
            { path: '/backups/:id/restore', element: <RestorePage /> },
            { path: '/activity', element: <ActivityPage /> },
            { path: '/activity/:id', element: <RunPage /> },
            { path: '/settings', element: <SettingsPage /> },
            { path: '/settings/notifications', element: <NotificationsPage /> },
            { path: '/settings/offsite', element: <OffsitePage /> },
            { path: '/settings/encryption', element: <EncryptionPage /> },
            { path: '/settings/account', element: <AccountPage /> },
            { path: '/settings/about', element: <AboutPage /> },
            { path: '*', element: <NotFoundPage /> },
          ],
        },
      ],
    },
  ],
  { basename: settings.basePath || '/' },
)
