import { type Context, Hono, type MiddlewareHandler } from 'hono'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import { formatDuration } from '../../shared/format.ts'
import {
  confirmInput,
  loginInput,
  passwordInput,
  secondFactorInput,
  setupInput,
} from '../../shared/schemas.ts'
import type { SessionInfo } from '../../shared/types.ts'
import type { User } from '../auth/accounts.ts'
import type { Session } from '../auth/sessions.ts'
import { safeEqual } from '../lib/crypto.ts'
import { AppError, notFound } from '../lib/errors.ts'
import { totpUri } from '../lib/totp.ts'
import type { Services } from '../services.ts'
import {
  type AppEnv,
  type Ctx,
  type Deps,
  param,
  readBody,
  requireConfirmed,
  throttleAddress,
  visitor,
} from './request.ts'

const COOKIE = 'postgres-backup'
type Keys = Parameters<Services['throttle']['wait']>[0]

/**
 * The cookie is only sent over https when the page itself was opened that way.
 * On a private network without https it still works, but without that protection.
 */
function cookieOptions(c: Ctx, basePath: string) {
  const secure = c.req.header('origin')?.startsWith('https:') ?? false
  return {
    secure,
    name: `${secure ? (basePath ? '__Secure-' : '__Host-') : ''}${COOKIE}`,
    path: `${basePath}/`,
  }
}

function startSession(c: Ctx, services: Services, user: User, stage: Session['stage']): void {
  const { config, sessions } = services
  const token = sessions.create(user.id, stage, visitor(c, config.trustProxy))
  const { name, secure, path } = cookieOptions(c, config.basePath)
  setCookie(c, name, token, {
    path,
    secure,
    httpOnly: true,
    sameSite: 'Strict',
    maxAge: Math.floor(config.sessionMaxMs / 1000),
  })
}

function clearCookies(c: Ctx, basePath: string): void {
  deleteCookie(c, COOKIE, { path: `${basePath}/` })
  if (c.req.header('origin')?.startsWith('https:')) {
    deleteCookie(c, `${basePath ? '__Secure-' : '__Host-'}${COOKIE}`, { path: `${basePath}/`, secure: true })
  }
}

export function findSession(c: Ctx, services: Services): { session: Session; user: User } | undefined {
  const cookies = getCookie(c as Context)
  // After a move to another path or to https, a browser can still send the cookie from before.
  for (const prefix of ['__Host-', '__Secure-', '']) {
    const token = cookies[prefix + COOKIE]
    const session = token && services.sessions.find(token, c.req.header('x-idle') !== '1')
    const user = session && services.accounts.byId(session.user_id)
    if (session && user) return { session, user }
  }
  return undefined
}

/** Everything behind this needs a complete sign-in. */
export const signedInOnly =
  (services: Services): MiddlewareHandler<AppEnv> =>
  async (c, next) => {
    const found = findSession(c, services)
    if (found?.session.stage !== 'full') {
      throw new AppError(401, 'signed-out', 'Sign in to continue.')
    }
    c.set('session', found.session)
    c.set('user', found.user)
    await next()
  }

/**
 * Counts an attempt before it is checked. A thousand guesses sent at the same
 * moment are then stopped as well as a thousand guesses in a row.
 */
function countAttempt(services: Services, keys: Keys): void {
  const wait = services.throttle.wait(keys)
  if (wait > 0) {
    throw new AppError(429, 'wait', `Too many wrong attempts. Try again in ${formatDuration(wait)}.`)
  }
  services.throttle.fail(keys)
}

const keysFor = (ip: string, account?: string): Keys => [
  ['address', throttleAddress(ip)],
  ...(account ? ([['account', account.toLowerCase()]] as Keys) : []),
]

export function publicAuthRoutes({ services, setupCode }: Deps): Hono<AppEnv> {
  const { accounts, audit, config, sessions, settings, throttle } = services
  const routes = new Hono<AppEnv>()

  /** Links in notifications use the address that people really open. */
  const rememberAddress = (c: Ctx) => {
    const origin = c.req.header('origin')
    if (origin && /^https?:\/\/[\w.:[\]-]+$/.test(origin))
      settings.setText('public-address', origin + config.basePath)
  }

  routes.get('/session', (c) => {
    if (!accounts.any()) return c.json({ state: 'setup' } satisfies SessionInfo)
    const found = findSession(c, services)
    if (!found) return c.json({ state: 'signed-out' } satisfies SessionInfo)
    if (found.session.stage === 'second-factor')
      return c.json({ state: 'second-factor' } satisfies SessionInfo)
    return c.json({
      state: 'signed-in',
      user: {
        username: found.user.username,
        twoFactor: found.user.totp_secret !== null,
        recoveryCodesLeft: accounts.recoveryCodesLeft(found.user),
      },
      confirmed: sessions.isConfirmed(found.session),
    } satisfies SessionInfo)
  })

  routes.post('/setup', async (c) => {
    if (accounts.any())
      throw new AppError(409, 'already-set-up', 'This app has already been set up. Sign in instead.')
    const input = await readBody(c, setupInput)
    const { ip } = visitor(c, config.trustProxy)
    const keys = keysFor(ip)
    countAttempt(services, keys)
    const code = input.code.toLowerCase().replace(/[^a-z0-9]/g, '')
    if (!setupCode.value || !safeEqual(code, setupCode.value.replaceAll('-', ''))) {
      const message = 'This is not the setup code. You find it in the log of the app.'
      throw new AppError(403, 'wrong-code', message, { fields: { code: message } })
    }
    throttle.clear(keys)
    const user = await accounts.createFirst(input.username, input.password)
    setupCode.value = null
    audit.add({ actor: user.username, action: 'account.created', ip })
    startSession(c, services, user, 'full')
    rememberAddress(c)
    return c.json({ ok: true })
  })

  routes.post('/login', async (c) => {
    const input = await readBody(c, loginInput)
    const { ip } = visitor(c, config.trustProxy)
    const keys = keysFor(ip, input.username)
    countAttempt(services, keys)
    const user = accounts.byName(input.username)
    if (!(await accounts.checkPassword(user, input.password)) || !user) {
      audit.add({ actor: input.username, action: 'login.failed', ip })
      throw new AppError(401, 'wrong-login', 'The username or password is not correct.')
    }
    if (user.totp_secret) {
      // The count only goes back to zero after the second step, or it could be used to guess codes for ever.
      startSession(c, services, user, 'second-factor')
      return c.json({ next: 'second-factor' })
    }
    throttle.clear(keys)
    startSession(c, services, user, 'full')
    audit.add({ actor: user.username, action: 'login', ip })
    rememberAddress(c)
    return c.json({ next: 'done' })
  })

  routes.post('/login/2fa', async (c) => {
    const found = findSession(c, services)
    if (found?.session.stage !== 'second-factor') {
      throw new AppError(401, 'signed-out', 'This took too long. Sign in again.')
    }
    const { code } = await readBody(c, secondFactorInput)
    const { ip } = visitor(c, config.trustProxy)
    const keys = keysFor(ip, found.user.username)
    countAttempt(services, keys)
    const used = accounts.checkSecondFactor(found.user, code)
    if (!used) {
      audit.add({ actor: found.user.username, action: 'login.failed', ip, detail: 'wrong code' })
      const message = 'This code is not correct. Wait for the next one, or use a recovery code.'
      throw new AppError(401, 'wrong-code', message, { fields: { code: message } })
    }
    throttle.clear(keys)
    sessions.remove(found.session.id)
    startSession(c, services, found.user, 'full')
    audit.add({
      actor: found.user.username,
      action: 'login',
      ip,
      detail: used === 'recovery' ? 'with a recovery code' : null,
    })
    rememberAddress(c)
    return c.json({ next: 'done' })
  })

  routes.post('/logout', (c) => {
    const found = findSession(c, services)
    if (found) {
      sessions.remove(found.session.id)
      audit.add({ actor: found.user.username, action: 'logout', ip: visitor(c, config.trustProxy).ip })
    }
    clearCookies(c, config.basePath)
    return c.json({ ok: true })
  })

  return routes
}

export function accountRoutes({ services }: Deps): Hono<AppEnv> {
  const { accounts, audit, config, sessions, throttle } = services
  const routes = new Hono<AppEnv>()
  const note = (c: Ctx, action: string, target?: string) =>
    audit.add({ actor: c.get('user').username, action, target, ip: visitor(c, config.trustProxy).ip })

  /** Checks the password of the person who is signed in, with the same limits as a login. */
  const checkOwnPassword = async (c: Ctx, password: string, field: string) => {
    const user = c.get('user')
    const keys = keysFor(visitor(c, config.trustProxy).ip, user.username)
    countAttempt(services, keys)
    if (!(await accounts.checkPassword(user, password))) {
      const message = 'This password is not correct.'
      throw new AppError(403, 'wrong-password', message, { fields: { [field]: message } })
    }
    throttle.clear(keys)
  }

  routes.post('/confirm-password', async (c) => {
    const { password } = await readBody(c, confirmInput)
    await checkOwnPassword(c, password, 'password')
    sessions.confirm(c.get('session'))
    return c.json({ ok: true })
  })

  routes.put('/account/password', async (c) => {
    const input = await readBody(c, passwordInput)
    await checkOwnPassword(c, input.current, 'current')
    const user = c.get('user')
    await accounts.setPassword(user, input.next)
    // Whoever knew the old password is signed out everywhere, and this session gets a new cookie.
    sessions.removeOthers(user.id, null)
    startSession(c, services, user, 'full')
    note(c, 'password.changed')
    return c.json({ ok: true })
  })

  routes.post('/account/totp', (c) => {
    requireConfirmed(c, services)
    const user = c.get('user')
    if (user.totp_secret) throw new AppError(409, 'already-on', 'Two-factor sign-in is already on.')
    const secret = accounts.proposeTotp(user)
    return c.json({ secret, uri: totpUri(secret, user.username, config.title) })
  })

  routes.post('/account/totp/confirm', async (c) => {
    const { code } = await readBody(c, secondFactorInput)
    const user = c.get('user')
    const recoveryCodes = accounts.confirmTotp(user, code)
    if (!recoveryCodes) {
      const message = 'This code is not correct. Check that the clock of your phone is right.'
      throw new AppError(422, 'wrong-code', message, { fields: { code: message } })
    }
    sessions.removeOthers(user.id, c.get('session').id)
    note(c, 'two-factor.on')
    return c.json({ recoveryCodes })
  })

  routes.delete('/account/totp', (c) => {
    requireConfirmed(c, services)
    accounts.disableTotp(c.get('user'))
    note(c, 'two-factor.off')
    return c.json({ ok: true })
  })

  routes.post('/account/recovery-codes', (c) => {
    requireConfirmed(c, services)
    const user = c.get('user')
    if (!user.totp_secret) throw new AppError(409, 'not-on', 'Turn on two-factor sign-in first.')
    const recoveryCodes = accounts.newRecoveryCodes(user)
    note(c, 'recovery-codes.new')
    return c.json({ recoveryCodes })
  })

  routes.get('/account/sessions', (c) => c.json(sessions.list(c.get('user').id, c.get('session').id)))

  routes.delete('/account/sessions/:id', (c) => {
    const id = param(c, 'id')
    const own = sessions.list(c.get('user').id, c.get('session').id).some((session) => session.id === id)
    if (!own || !sessions.remove(id)) throw notFound('This session')
    note(c, 'session.removed')
    return c.json({ ok: true })
  })

  routes.delete('/account/sessions', (c) => {
    const removed = sessions.removeOthers(c.get('user').id, c.get('session').id)
    note(c, 'session.removed', 'all others')
    return c.json({ removed })
  })

  return routes
}
