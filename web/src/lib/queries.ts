import { keepPreviousData, QueryClient, queryOptions } from '@tanstack/react-query'
import type {
  AuditEntry,
  Backup,
  Database,
  DeviceSession,
  EncryptionSettings,
  Inspection,
  NotificationSettings,
  OffsiteSettings,
  Overview,
  Page,
  Run,
  RunDetail,
  Schedule,
  SessionInfo,
  SystemInfo,
} from '../../../shared/types.ts'
import { ApiError, get } from './api.ts'
import { localZone } from './settings.ts'

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      // Live events say when something has changed, so nothing needs to be asked for twice.
      staleTime: 30_000,
      refetchOnWindowFocus: false,
      retry: (failures, error) => !(error instanceof ApiError && error.status >= 400) && failures < 2,
    },
  },
})

const query = (values: Record<string, string | number | undefined>): string => {
  const entries = Object.entries(values).filter(([, value]) => value !== undefined && value !== '')
  return entries.length > 0
    ? `?${new URLSearchParams(entries.map(([key, value]) => [key, String(value)]))}`
    : ''
}
const tz = query({ tz: localZone })

export interface AllSettings {
  notifications: NotificationSettings
  offsite: OffsiteSettings
  encryption: EncryptionSettings
}

export interface BackupFilter {
  database?: string
  search?: string
  limit?: number
}
export interface RunFilter {
  database?: string
  schedule?: string
  kind?: string
  status?: string
  limit?: number
}

export const queries = {
  session: queryOptions({
    queryKey: ['session'],
    queryFn: ({ signal }) => get<SessionInfo>('/session', signal),
    staleTime: Number.POSITIVE_INFINITY,
  }),
  overview: queryOptions({
    queryKey: ['overview'],
    queryFn: ({ signal }) => get<Overview>(`/overview${tz}`, signal),
  }),
  databases: queryOptions({
    queryKey: ['databases'],
    queryFn: ({ signal }) => get<Database[]>(`/databases${tz}`, signal),
  }),
  database: (id: string) =>
    queryOptions({
      queryKey: ['databases', id],
      queryFn: ({ signal }) => get<Database>(`/databases/${id}${tz}`, signal),
    }),
  inspection: (id: string) =>
    queryOptions({
      queryKey: ['inspection', id],
      queryFn: ({ signal }) => get<Inspection>(`/databases/${id}/inspect`, signal),
      staleTime: 5 * 60_000,
      retry: false,
    }),
  schedules: (database?: string) =>
    queryOptions({
      queryKey: ['schedules', { database }],
      queryFn: ({ signal }) => get<Schedule[]>(`/schedules${query({ database })}`, signal),
    }),
  backup: (id: string) =>
    queryOptions({
      queryKey: ['backups', id],
      queryFn: ({ signal }) => get<Backup>(`/backups/${id}`, signal),
    }),
  run: (id: string) =>
    queryOptions({
      queryKey: ['runs', id],
      queryFn: ({ signal }) => get<RunDetail>(`/runs/${id}`, signal),
    }),
  settings: queryOptions({
    queryKey: ['settings'],
    queryFn: ({ signal }) => get<AllSettings>('/settings', signal),
  }),
  system: queryOptions({
    queryKey: ['system'],
    queryFn: ({ signal }) => get<SystemInfo>('/system', signal),
  }),
  sessions: queryOptions({
    queryKey: ['sessions'],
    queryFn: ({ signal }) => get<DeviceSession[]>('/account/sessions', signal),
  }),
}

const pages = <T>(key: string, path: string, filter: object) => ({
  queryKey: [key, 'list', filter],
  queryFn: ({ pageParam, signal }: { pageParam: string; signal: AbortSignal }) =>
    get<Page<T>>(`${path}${query({ ...filter, before: pageParam })}`, signal),
  initialPageParam: '',
  getNextPageParam: (last: Page<T>) => last.next ?? undefined,
  placeholderData: keepPreviousData,
})

/** Lists that load more on demand, for useInfiniteQuery. */
export const lists = {
  backups: (filter: BackupFilter) => pages<Backup>('backups', '/backups', filter),
  runs: (filter: RunFilter) => pages<Run>('runs', '/runs', filter),
  audit: () => pages<AuditEntry>('audit', '/audit', {}),
}
