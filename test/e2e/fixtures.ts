import { AxeBuilder } from '@axe-core/playwright'
import { type APIRequestContext, test as base, expect, type Page } from '@playwright/test'

export const USER = { username: 'mo', password: 'correct horse battery' }
/** Where the setup keeps the session for the tests that only look at pages. */
export const SESSION = 'test-results/session.json'

export interface EmptyApp {
  url: string
  /** The setup code from its log. */
  code: string
  /** A database that it can back up, with one table called "things". */
  target: { host: string; port: number; dbname: string; username: string; password: string }
}

interface Fixtures {
  /** A new app without an account. */
  empty: EmptyApp
  /** A new app in which the browser is signed in. */
  fresh: EmptyApp & { api: Api }
  /** What the browser complained about. Checked at the end of every test. */
  complaints: string[]
}

type Api = <T = any>(method: string, path: string, data?: unknown) => Promise<T>

/** Talks to the app with the session of the browser. */
export const apiOf =
  (request: APIRequestContext, url: string): Api =>
  async (method, path, data) => {
    const answer = await request.fetch(`${url}/api${path}`, {
      method,
      data: method === 'GET' ? undefined : (data ?? {}),
      headers: { Origin: new URL(url).origin },
    })
    expect(answer.ok(), `${method} ${path}: ${await answer.text()}`).toBe(true)
    return answer.json()
  }

export const test = base.extend<Fixtures>({
  complaints: [
    async ({ page }, use) => {
      const complaints: string[] = []
      page.on('pageerror', (error) => complaints.push(String(error)))
      page.on('console', (message) => {
        // The browser reports every refused request. Tests provoke those on purpose.
        const refused = /^Failed to load resource: the server responded with a status of 4/
        if (message.type() === 'error' && !refused.test(message.text())) complaints.push(message.text())
      })
      await use(complaints)
      expect(complaints, 'errors in the browser console').toEqual([])
    },
    { auto: true },
  ],
  // biome-ignore lint/correctness/noEmptyPattern: Playwright needs the braces
  empty: async ({}, use) => {
    const answer = await fetch('http://127.0.0.1:4179/fresh')
    await use((await answer.json()) as EmptyApp)
  },
  fresh: async ({ empty, page }, use) => {
    const api = apiOf(page.request, empty.url)
    await api('POST', '/setup', { code: empty.code, ...USER })
    await use({ ...empty, api })
  },
})

/** Adds the database of an empty app, without the browser. */
export const addDatabase = ({ api, target }: EmptyApp & { api: Api }, name = 'Things') =>
  api<{ id: string }>('POST', '/databases', { ...target, name, sslRootCert: undefined })

/** The page is there when its title is, and nothing is being loaded any more. */
export async function ready(page: Page): Promise<void> {
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
  await expect(page.getByText('Loading', { exact: true })).toHaveCount(0)
}

const RULES = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice']

/** Checks what is on the screen now: it is accessible, and nothing sticks out of the page or a dialog. */
export async function looksRight(page: Page, when: string): Promise<void> {
  // Colours that are still fading would be measured halfway.
  await page.evaluate(() =>
    Promise.allSettled(document.getAnimations().map((animation) => animation.finished)),
  )
  const wide = await page.evaluate(() =>
    [document.documentElement, ...document.querySelectorAll('dialog')]
      .filter((element) => element.scrollWidth > element.clientWidth)
      .map((element) => `${element.tagName}: ${element.scrollWidth} in ${element.clientWidth} pixels`),
  )
  expect(wide, `wider than its place: ${when}`).toEqual([])
  const { violations } = await new AxeBuilder({ page }).withTags(RULES).analyze()
  const found = violations.flatMap(({ id, nodes }) => nodes.map((node) => `${id}: ${node.html}`))
  expect(found, `accessibility: ${when}`).toEqual([])
}

export { expect }
