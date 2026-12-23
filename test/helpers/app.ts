import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { loadConfig } from '../../server/config.ts'
import { type RunningApp, startApp } from '../../server/main.ts'
import type { Toolbox } from '../../server/pg/tools.ts'
import type { Page, Run, RunDetail } from '../../shared/types.ts'

export const USER = { username: 'mo', password: 'correct horse battery' }

export interface Answer<T = any> {
  status: number
  headers: Headers
  body: T
}

export interface Client {
  get: <T = any>(path: string, headers?: Record<string, string>) => Promise<Answer<T>>
  post: <T = any>(path: string, body?: unknown, headers?: Record<string, string>) => Promise<Answer<T>>
  put: <T = any>(path: string, body?: unknown) => Promise<Answer<T>>
  patch: <T = any>(path: string, body?: unknown) => Promise<Answer<T>>
  delete: <T = any>(path: string, body?: unknown) => Promise<Answer<T>>
  cookies: Map<string, string>
  /** Waits for a run to end and returns it with its log. */
  finished: (run: { id: string } | Answer<Run>) => Promise<RunDetail>
}

export interface TestApp extends RunningApp {
  dir: string
  url: string
  /** A new visitor without cookies. */
  visitor: () => Client
  /** A visitor who has created the account and is signed in. */
  signedIn: () => Promise<Client>
  /** Stops and starts the app again with the same data. */
  restart: (env?: Record<string, string>) => Promise<TestApp>
}

export function makeFolder(): string {
  return mkdtempSync(join(tmpdir(), 'pgb-app-'))
}

export async function startTestApp(
  options: { env?: Record<string, string>; toolbox?: Toolbox; dir?: string } = {},
): Promise<TestApp> {
  const dir = options.dir ?? makeFolder()
  const config = loadConfig(
    {
      PORT: '0',
      TZ: 'UTC',
      LOG_LEVEL: process.env.TEST_LOG ?? 'silent',
      DATA_DIR: join(dir, 'data'),
      BACKUP_DIR: join(dir, 'backups'),
      // Not in the folder of the app: when the tests run as root, the test server runs as another user.
      SANDBOX_DIR: join('/var/tmp', `pgb-sandbox-${basename(dir)}`),
      ...options.env,
    },
    dir,
  )
  const app = await startApp(config, options.toolbox)
  const url = `http://127.0.0.1:${app.port}${config.basePath}`
  const makeVisitor = () => visitor(url)
  const { stop } = app
  return Object.assign(app, {
    dir,
    url,
    visitor: makeVisitor,
    signedIn: async () => {
      const client = makeVisitor()
      const answer = app.setupCode.value
        ? await client.post('/api/setup', { code: app.setupCode.value, ...USER })
        : await client.post('/api/login', USER)
      if (answer.status !== 200) throw new Error(JSON.stringify(answer.body))
      return client
    },
    restart: async (env?: Record<string, string>) => {
      await stop()
      return startTestApp({ ...options, env: { ...options.env, ...env }, dir })
    },
    stop: async () => {
      await stop()
      rmSync(dir, { recursive: true, force: true })
      rmSync(config.sandboxDir, { recursive: true, force: true })
    },
  })
}

function visitor(url: string): Client {
  const cookies = new Map<string, string>()
  const call = async (
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ): Promise<Answer> => {
    const response = await fetch(url + path, {
      method,
      redirect: 'manual',
      headers: {
        Origin: new URL(url).origin,
        ...(method === 'GET' ? {} : { 'Content-Type': 'application/json' }),
        ...(cookies.size > 0
          ? { Cookie: [...cookies].map(([name, value]) => `${name}=${value}`).join('; ') }
          : {}),
        ...headers,
      },
      body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
    })
    for (const line of response.headers.getSetCookie()) {
      const [pair = ''] = line.split(';')
      const [name = '', value = ''] = pair.split('=')
      if (value === '' || /max-age=0/i.test(line)) cookies.delete(name)
      else cookies.set(name, value)
    }
    const isJson = response.headers.get('content-type')?.includes('json')
    return {
      status: response.status,
      headers: response.headers,
      body: isJson ? await response.json() : Buffer.from(await response.arrayBuffer()),
    }
  }
  const client: Client = {
    cookies,
    get: (path, headers) => call('GET', path, undefined, headers),
    post: (path, body, headers) => call('POST', path, body, headers),
    put: (path, body) => call('PUT', path, body),
    patch: (path, body) => call('PATCH', path, body),
    delete: (path, body) => call('DELETE', path, body),
    finished: async (started) => {
      if ('status' in started && 'body' in started && started.status !== 202) {
        throw new Error(`The run was not started: ${JSON.stringify(started.body)}`)
      }
      const id = 'body' in started ? started.body.id : started.id
      for (;;) {
        const { body } = await client.get<RunDetail>(`/api/runs/${id}`)
        if (!['queued', 'running'].includes(body.status)) return body
        await sleep(40)
      }
    },
  }
  return client
}

export const items = async <T>(answer: Promise<Answer<Page<T>>>): Promise<T[]> => (await answer).body.items
