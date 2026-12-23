import { type InfiniteData, useQueryClient } from '@tanstack/react-query'
import { useEffect } from 'react'
import type { LiveEvent, Overview, Page, Run, RunDetail } from '../../../shared/types.ts'
import { address } from './api.ts'
import { queries } from './queries.ts'
import { toast } from './toast.ts'
import { isActive, runOutcome } from './words.ts'

/** A hidden tab lets go of its connection: browsers allow only six of them per server. */
const CLOSE_AFTER_HIDDEN = 60_000

/** What has to be loaded again when something changed on the server. */
const AFFECTED = {
  databases: ['databases', 'overview', 'inspection'],
  schedules: ['schedules', 'databases', 'overview'],
  backups: ['backups', 'databases', 'overview'],
  settings: ['settings', 'overview'],
} as const

/** Keeps all open pages up to date while someone is signed in. */
export function useLiveUpdates(): void {
  const client = useQueryClient()
  useEffect(() => {
    let source: EventSource | undefined
    let hiddenTimer: ReturnType<typeof setTimeout> | undefined
    let refreshTimer: ReturnType<typeof setTimeout> | undefined
    const stale = new Set<string>()

    // Changes come in bursts, so they are collected for a moment.
    const refresh = (keys: readonly string[]) => {
      for (const key of keys) stale.add(key)
      refreshTimer ??= setTimeout(() => {
        refreshTimer = undefined
        for (const key of stale) void client.invalidateQueries({ queryKey: [key] })
        stale.clear()
      }, 200)
    }

    const onEvent = (event: LiveEvent) => {
      if (event.type === 'changed') return refresh(event.topics.flatMap((topic) => AFFECTED[topic]))
      if (event.type === 'log') {
        client.setQueryData<RunDetail>(['runs', event.runId], (run) => {
          const end = event.from + event.text.length
          if (!run || end <= run.logEnd) return run
          if (event.from > run.logEnd) {
            // Lines were missed. The whole log comes with the next request.
            void client.invalidateQueries({ queryKey: ['runs', event.runId] })
            return run
          }
          return { ...run, log: run.log + event.text.slice(run.logEnd - event.from), logEnd: end }
        })
        return
      }
      const { run } = event
      const isNew = !putRun(run)
      if (isNew || !isActive(run)) refresh(['runs', 'overview'])
      const watching = location.pathname.endsWith(`/activity/${run.id}`)
      if (!isActive(run) && run.actor && !watching) toast(runOutcome(run))
    }

    /** Updates the run wherever it is shown. Returns false when no list knows it yet. */
    const putRun = (run: Run): boolean => {
      let known = false
      const replace = (old: Run) => {
        if (old.id !== run.id) return old
        known = true
        return { ...old, ...run }
      }
      client.setQueryData<RunDetail>(['runs', run.id], (old) => old && (replace(old) as RunDetail))
      client.setQueriesData<InfiniteData<Page<Run>>>(
        { queryKey: ['runs', 'list'] },
        (data) =>
          data && {
            ...data,
            pages: data.pages.map((page) => ({ ...page, items: page.items.map(replace) })),
          },
      )
      client.setQueryData<Overview>(
        ['overview'],
        (old) => old && { ...old, active: old.active.map(replace), recent: old.recent.map(replace) },
      )
      return known
    }

    const open = () => {
      let lost = false
      source = new EventSource(address('/events'))
      source.onmessage = (message) => onEvent(JSON.parse(message.data))
      source.onopen = () => {
        // Whatever happened while there was no connection was missed.
        if (lost) void client.invalidateQueries()
        lost = false
      }
      source.onerror = () => {
        lost = true
        // The browser connects again by itself, unless the server refused, which means: signed out.
        if (source?.readyState === EventSource.CLOSED) void client.invalidateQueries(queries.session)
      }
    }
    const close = () => {
      source?.close()
      source = undefined
    }
    const onVisibility = () => {
      clearTimeout(hiddenTimer)
      if (document.hidden) {
        hiddenTimer = setTimeout(close, CLOSE_AFTER_HIDDEN)
      } else if (!source) {
        open()
        void client.invalidateQueries()
      }
    }

    open()
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      document.removeEventListener('visibilitychange', onVisibility)
      clearTimeout(hiddenTimer)
      clearTimeout(refreshTimer)
      close()
    }
  }, [client])
}
