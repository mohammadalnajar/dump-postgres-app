import { createServer } from 'node:http'
import { join } from 'node:path'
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
  if (request.url !== '/fresh') return response.end('ready')
  const app = await start({ APP_BASE_PATH: '/tools/backup' })
  const target = await postgres.createDatabase(
    `fresh_${++databases}`,
    'CREATE TABLE things AS SELECT 1 AS id;',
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
