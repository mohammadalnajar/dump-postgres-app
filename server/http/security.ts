import type { MiddlewareHandler } from 'hono'
import { AppError } from '../lib/errors.ts'
import type { AppEnv, Ctx } from './request.ts'

const CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "manifest-src 'self'",
  "form-action 'self'",
  "base-uri 'self'",
  "frame-ancestors 'none'",
].join('; ')

export const securityHeaders: MiddlewareHandler<AppEnv> = async (c, next) => {
  await next()
  const { headers } = c.res
  headers.set('Content-Security-Policy', CONTENT_SECURITY_POLICY)
  headers.set('X-Content-Type-Options', 'nosniff')
  headers.set('X-Frame-Options', 'DENY')
  headers.set('Referrer-Policy', 'no-referrer')
  headers.set('Cross-Origin-Opener-Policy', 'same-origin')
  headers.set('Cross-Origin-Resource-Policy', 'same-origin')
  headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()')
  headers.set('X-Robots-Tag', 'noindex')
}

const SAFE = new Set(['GET', 'HEAD', 'OPTIONS'])

/**
 * Refuses changes that were sent by another website in the visitor's browser.
 *
 * Browsers say where a request comes from. On plain http they leave out
 * Sec-Fetch-Site, but Origin is always there. A request with neither does not
 * come from a browser, so there is no signed-in visitor to abuse.
 */
export const sameOriginOnly: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (!SAFE.has(c.req.method)) {
    if (!isSameOrigin(c)) {
      throw new AppError(403, 'cross-site', 'This request came from another website and was refused.', {
        hint: 'If you use a reverse proxy, let it pass on the original Host header.',
      })
    }
    const type = c.req.header('content-type')?.split(';')[0]?.trim().toLowerCase()
    // A form on another site cannot send JSON, which makes this a second line of defence.
    if (c.req.method !== 'DELETE' && type !== 'application/json') {
      throw new AppError(415, 'not-json', 'Send the request as application/json.')
    }
  }
  await next()
}

function isSameOrigin(c: Ctx): boolean {
  const site = c.req.header('sec-fetch-site')
  if (site !== undefined) return site === 'same-origin'
  const origin = c.req.header('origin')
  if (origin === undefined) return true
  const host = c.req.header('host') ?? ''
  try {
    const from = new URL(origin)
    // Some proxies pass on the host name without its port.
    return from.host === host || (!/:\d+$/.test(host) && from.hostname === host)
  } catch {
    return false
  }
}

export const noStore: MiddlewareHandler<AppEnv> = async (c, next) => {
  await next()
  if (!c.res.headers.has('Cache-Control')) c.res.headers.set('Cache-Control', 'no-store')
}
