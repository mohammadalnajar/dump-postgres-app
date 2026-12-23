import type { HttpBindings } from '@hono/node-server'
import type { Context } from 'hono'
import type { z } from 'zod'
import type { User } from '../auth/accounts.ts'
import type { Session, Visitor } from '../auth/sessions.ts'
import type { Runner } from '../jobs/runner.ts'
import { AppError } from '../lib/errors.ts'
import type { Services } from '../services.ts'

export interface AppEnv {
  Bindings: HttpBindings
  Variables: { user: User; session: Session }
}
export type Ctx = Context<AppEnv>

/** What the routes need besides the request. */
export interface Deps {
  services: Services
  runner: Runner
  /** Needed to create the first account. Null once there is one. */
  setupCode: { value: string | null }
}

/** Reads and checks a JSON body. Problems are reported per field, so a form can show them in place. */
export async function readBody<T extends z.ZodType>(c: Ctx, schema: T): Promise<z.infer<T>> {
  let json: unknown
  try {
    json = await c.req.json()
  } catch {
    throw new AppError(400, 'bad-json', 'The request could not be read.')
  }
  return check(schema, json)
}

export function check<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
  const result = schema.safeParse(value)
  if (result.success) return result.data
  const fields: Record<string, string> = {}
  for (const issue of result.error.issues) fields[issue.path.join('.')] ??= issue.message
  const first = result.error.issues[0]!
  throw new AppError(422, 'invalid', first.message, { fields })
}

export function visitor(c: Ctx, trustProxy: number): Visitor {
  return { ip: clientIp(c, trustProxy), userAgent: c.req.header('user-agent') ?? '' }
}

/**
 * The address of the visitor. X-Forwarded-For can be made up by anyone, so only
 * the entries that our own proxies added are believed, counted from the right.
 */
export function clientIp(c: Ctx, trustProxy: number): string {
  const peer = normalizeIp(c.env?.incoming?.socket?.remoteAddress ?? 'unknown')
  if (trustProxy === 0) return peer
  const chain = (c.req.header('x-forwarded-for') ?? '')
    .split(',')
    .map((part) => normalizeIp(part.trim()))
    .filter(Boolean)
  return chain.at(-trustProxy) ?? chain[0] ?? peer
}

const normalizeIp = (ip: string) => ip.replace(/^::ffff:(?=\d+\.)/, '').slice(0, 64)

/** One household or server usually owns a whole /64 of IPv6 addresses, so they count as one. */
export function throttleAddress(ip: string): string {
  if (!ip.includes(':')) return ip
  const [head = '', tail = ''] = ip.split('::')
  const left = head.split(':').filter(Boolean)
  const right = tail.split(':').filter(Boolean)
  const all = ip.includes('::')
    ? [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right]
    : left
  return `${all
    .slice(0, 4)
    .map((part) => part.replace(/^0+(?=.)/, '').toLowerCase())
    .join(':')}::/64`
}

export function param(c: Ctx, name: string): string {
  return c.req.param(name) ?? ''
}

/** ?limit= and ?before= for lists that load more on demand. */
export function paging(c: Ctx, fallback = 50): { limit: number; before?: number } {
  const limit = Number(c.req.query('limit') ?? fallback)
  const before = Number(c.req.query('before') || Number.NaN)
  return {
    limit: Number.isInteger(limit) ? Math.min(200, Math.max(1, limit)) : fallback,
    before: Number.isFinite(before) ? before : undefined,
  }
}

/** Sensitive actions need the password again, so an unlocked screen is not enough. */
export function requireConfirmed(c: Ctx, services: Services): void {
  if (!services.sessions.isConfirmed(c.get('session'))) {
    throw new AppError(403, 'confirm-password', 'Enter your password to continue.')
  }
}
