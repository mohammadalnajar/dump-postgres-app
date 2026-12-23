import type { Page } from '@playwright/test'
import type { Backup, Database, Page as ListPage, Run, Schedule } from '../../shared/types.ts'
import { apiOf, expect, looksRight, ready, SESSION, test } from './fixtures.ts'

test.use({ storageState: SESSION })

const SIZES = [
  { width: 375, height: 812 },
  { width: 768, height: 1024 },
  { width: 1024, height: 768 },
  { width: 1440, height: 900 },
]

type Find = <T>(path: string) => Promise<T>

const database = async (find: Find, name: string) =>
  (await find<Database[]>('/databases')).find((each) => each.name === name)!.id
const backup = async (find: Find) => {
  const shop = await database(find, 'Shop')
  return (await find<ListPage<Backup>>(`/backups?database=${shop}`)).items[0]!.id
}
const run = async (find: Find, name: string, query = '') => {
  const id = await database(find, name)
  return (await find<ListPage<Run>>(`/runs?database=${id}${query}`)).items[0]!.id
}

const PAGES: Record<string, (find: Find) => string | Promise<string>> = {
  Overview: () => '/',
  'Add a database': () => '/databases/new',
  'A protected database': async (find) => `/databases/${await database(find, 'Shop')}`,
  'A failing database': async (find) => `/databases/${await database(find, 'Analytics')}`,
  'A database without backups': async (find) => `/databases/${await database(find, 'Old wiki')}`,
  'Change a connection': async (find) => `/databases/${await database(find, 'Shop')}/edit`,
  'A first schedule': async (find) => `/databases/${await database(find, 'Old wiki')}/schedules/new`,
  'Change a schedule': async (find) => {
    const id = await database(find, 'Shop')
    const [schedule] = await find<Schedule[]>(`/schedules?database=${id}`)
    return `/databases/${id}/schedules/${schedule!.id}`
  },
  Backups: () => '/backups',
  'A backup': async (find) => `/backups/${await backup(find)}`,
  'Restore a backup': async (find) => `/backups/${await backup(find)}/restore`,
  Activity: () => '/activity',
  'Who did what': () => '/activity?view=changes',
  'A finished run': async (find) => `/activity/${await run(find, 'Shop')}`,
  'A failed run': async (find) => `/activity/${await run(find, 'Analytics', '&status=problem')}`,
  Settings: () => '/settings',
  Notifications: () => '/settings/notifications',
  'Off-site copies': () => '/settings/offsite',
  Encryption: () => '/settings/encryption',
  Account: () => '/settings/account',
  About: () => '/settings/about',
  'A page that does not exist': () => '/nothing/here',
}

for (const [name, path] of Object.entries(PAGES)) {
  test(`${name}: fits every screen, in light and dark, and is accessible`, async ({ page, baseURL }) => {
    const api = apiOf(page.request, baseURL!)
    await page.goto(await path((address) => api('GET', address)))
    await ready(page)
    for (const size of SIZES) {
      await page.setViewportSize(size)
      expect(await splitWords(page), `words split over two lines at ${size.width}`).toEqual([])
      if (size.width < 1024) expect(await smallTargets(page), `small targets at ${size.width}`).toEqual([])
      for (const colorScheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme })
        await looksRight(page, `at ${size.width}, ${colorScheme}`)
      }
    }
  })
}

/** Everything that a thumb has to hit is 44 pixels high. Links in running text are the exception. */
const smallTargets = (page: Page) =>
  page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>('button, select, input, textarea, nav a, summary')]
      .filter((element) => {
        const box = (element.closest('label') ?? element).getBoundingClientRect()
        const mark = element.matches('[type=checkbox], [type=radio]')
        const text = element.classList.contains('link') || element.classList.contains('sr-only')
        return box.height > 0 && !text && !mark && (box.height < 44 || box.width < 44)
      })
      .map((element) => element.outerHTML.slice(0, 160)),
  )

/** Only something without a space, such as a path or a key, may be cut at the end of a line. */
const splitWords = (page: Page) =>
  page.evaluate(() => {
    const found: string[] = []
    const texts = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
    const range = document.createRange()
    while (texts.nextNode()) {
      const text = texts.currentNode as Text
      if (text.parentElement?.closest('pre, script, option, .font-mono, .sr-only, .max-md\\:sr-only'))
        continue
      for (const { 0: word, index } of text.data.matchAll(/[^\s\u2010-\u2014/-]+/g)) {
        range.setStart(text, index)
        range.setEnd(text, index + word.length)
        const lines = new Set([...range.getClientRects()].map((box) => Math.round(box.top)))
        if (lines.size > 1) found.push(word)
      }
    }
    return found
  })
