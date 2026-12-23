import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import type { ApiErrorBody } from '../../shared/types.ts'
import { AppError, errorMessage } from '../lib/errors.ts'
import { log } from '../lib/log.ts'
import { accountRoutes, publicAuthRoutes, signedInOnly } from './auth-routes.ts'
import { dataRoutes } from './data-routes.ts'
import { eventStream } from './events.ts'
import type { AppEnv, Deps } from './request.ts'
import { noStore, sameOriginOnly, securityHeaders } from './security.ts'
import { settingsRoutes } from './settings-routes.ts'
import { StaticFiles } from './static.ts'

/** A certificate can be 200 KB; nothing else that people send is larger. */
const LARGEST_BODY = 400_000

export function createApp(deps: Deps): Hono<AppEnv> {
  const { config, db } = deps.services
  const files = new StaticFiles(config)
  if (!files.ready) log.warn('the web pages have not been built', { folder: config.webDir })

  const api = new Hono<AppEnv>()
  api.use(noStore, sameOriginOnly)
  api.use(
    bodyLimit({
      maxSize: LARGEST_BODY,
      onError: (c) => {
        // The rest of the body is never read, so this connection cannot be used again.
        c.header('Connection', 'close')
        throw new AppError(413, 'too-large', 'The request is too large.')
      },
    }),
  )
  api.route('/', publicAuthRoutes(deps))
  // Everything that is registered below this line needs a complete sign-in.
  api.use(signedInOnly(deps.services))
  api.route('/', accountRoutes(deps))
  api.route('/', dataRoutes(deps))
  api.route('/', settingsRoutes(deps))
  api.get('/events', (c) => eventStream(c, deps.services))
  api.all('*', () => {
    throw new AppError(404, 'not-found', 'This address does not exist.')
  })

  const site = new Hono<AppEnv>()
  site.get('/health', (c) => {
    db.get('SELECT 1')
    c.header('Cache-Control', 'no-store')
    return c.json({ status: 'ok' })
  })
  site.route('/api', api)
  site.get('*', (c) => {
    const { pathname } = new URL(c.req.url)
    const path = pathname.startsWith(`${config.basePath}/`)
      ? pathname.slice(config.basePath.length)
      : pathname
    return files.serve(c, path)
  })

  const app = new Hono<AppEnv>()
  app.use(securityHeaders)
  if (config.basePath) {
    app.get(config.basePath, (c) => c.redirect(`${config.basePath}/`))
    app.route(config.basePath, site)
  }
  // Also without the prefix: some reverse proxies remove it, and health checks do not know it.
  app.route('/', site)

  app.onError((error, c) => {
    const known = error instanceof AppError
    // Only log what went wrong inside; a wrong password is not an error of the app.
    if (!known && !c.req.raw.signal.aborted) {
      log.error('a request failed', {
        path: c.req.path,
        reason: errorMessage(error),
        stack: (error as Error).stack,
      })
    }
    const body: ApiErrorBody = {
      error: known
        ? { code: error.code, message: error.message, hint: error.hint, fields: error.fields }
        : {
            code: 'internal',
            message: 'Something went wrong in the app. The log of the server has the details.',
          },
    }
    return c.json(body, (known ? error.status : 500) as ContentfulStatusCode)
  })
  return app
}
