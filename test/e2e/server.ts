import { createServer } from 'node:http'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import { setTimeout as sleep } from 'node:timers/promises'
import { startTestApp, type TestApp } from '../helpers/app.ts'
import { fillDemo } from '../helpers/demo.ts'
import { startPostgres } from '../helpers/postgres.ts'

/**
 * What the browser tests run against: a real app with a month of history on
 * port 4180, a real PostgreSQL server, and an empty app for every test that
 * asks for one at http://127.0.0.1:4179/fresh.
 */
const WEB_DIR = join(import.meta.dirname, '../../dist/web')
const postgres = await startPostgres()
const { toolbox } = postgres
const apps: TestApp[] = []

const start = async (env: Record<string, string> = {}) => {
  const app = await startTestApp({ env: { WEB_DIR, ...env }, toolbox })
  apps.push(app)
  return app
}

await fillDemo(await start({ PORT: '4180' }), postgres)

let databases = 0
const control = createServer(async (request, response) => {
  // Holds a table of a database, or lets go of it, so that a test can look at a backup that has to wait.
  if (request.url === '/lock') {
    const name = await text(request)
    void postgres
      .sql(
        `SET application_name = 'lock on ${name}'; BEGIN; LOCK TABLE public.things; SELECT pg_sleep(60);`,
        name,
      )
      .catch(() => {})
    const held = `SELECT count(*) FROM pg_stat_activity WHERE application_name = 'lock on ${name}' AND wait_event = 'PgSleep';`
    while ((await postgres.sql(held)) === '0') await sleep(50)
    return response.end(name)
  }
  if (request.url === '/unlock') {
    const name = await text(request)
    await postgres.sql(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = 'lock on ${name}';`,
    )
    return response.end()
  }
  // As if the sign-in was a while ago: the app asks for the password again.
  if (request.url === '/later') {
    const url = await text(request)
    apps.find((app) => app.url === url)?.services.db.run('UPDATE sessions SET confirmed_at = 0')
    return response.end()
  }
  if (request.url !== '/fresh') return response.end('ready')
  const app = await start({ APP_BASE_PATH: '/tools/backup' })
  const target = await postgres.createDatabase(
    `fresh_${++databases}`,
    'SET ROLE app; CREATE TABLE things AS SELECT 1 AS id;',
  )
  response.end(JSON.stringify({ url: app.url, code: app.setupCode.value, target }))
})
control.listen(4179, '127.0.0.1', () => console.log('The test apps are ready.'))

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, async () => {
    control.close()
    for (const app of apps) await app.stop()
    await postgres.stop()
    process.exit()
  })
}
