import type { ApiErrorBody } from '../../../shared/types.ts'
import { settings } from './settings.ts'

/** Anything that went wrong with a request, in words that can be shown. */
export class ApiError extends Error {
  readonly status: number
  readonly code: string
  readonly hint?: string
  readonly fields: Record<string, string>

  constructor(status: number, error: ApiErrorBody['error']) {
    super(error.message)
    this.name = 'ApiError'
    this.status = status
    this.code = error.code
    this.hint = error.hint
    this.fields = error.fields ?? {}
  }
}

export const toApiError = (error: unknown): ApiError =>
  error instanceof ApiError
    ? error
    : new ApiError(0, { code: 'page', message: error instanceof Error ? error.message : String(error) })

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'

const IDLE_AFTER = 5 * 60_000
let lastInput = Date.now()
for (const event of ['pointerdown', 'keydown', 'wheel', 'touchmove'] as const) {
  addEventListener(event, () => (lastInput = Date.now()), { passive: true, capture: true })
}

/** Set by the dialog that asks for the password. Returns false when it was closed. */
let askPassword: () => Promise<boolean> = async () => false
export const onPasswordNeeded = (ask: () => Promise<boolean>) => {
  askPassword = ask
}

/** Set by the app, to go back to the sign-in page. */
let signedOut = () => {}
export const onSignedOut = (handler: () => void) => {
  signedOut = handler
}

export const address = (path: string): string => `${settings.basePath}/api${path}`

export async function api<T>(method: Method, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const response = await send(method, path, body, signal)
  if (response.ok) return (await response.json()) as T
  const error = await readError(response)
  // Sensitive actions need the password again. The request is repeated once it was entered.
  if (error.code === 'confirm-password' && (await askPassword())) return api<T>(method, path, body, signal)
  if (error.code === 'signed-out') signedOut()
  throw error
}

export const get = <T>(path: string, signal?: AbortSignal) => api<T>('GET', path, undefined, signal)

async function send(method: Method, path: string, body: unknown, signal?: AbortSignal): Promise<Response> {
  const headers: Record<string, string> = {}
  if (method !== 'GET') headers['Content-Type'] = 'application/json'
  // Requests that the page makes by itself must not keep a session alive for ever.
  if (Date.now() - lastInput > IDLE_AFTER) headers['X-Idle'] = '1'
  try {
    return await fetch(address(path), {
      method,
      headers,
      body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
      signal,
    })
  } catch (error) {
    if (signal?.aborted) throw error
    throw new ApiError(0, {
      code: 'offline',
      message: 'The app does not answer.',
      hint: 'Check your connection, and that the server is running.',
    })
  }
}

async function readError(response: Response): Promise<ApiError> {
  try {
    return new ApiError(response.status, ((await response.json()) as ApiErrorBody).error)
  } catch {
    // Not from the app itself: a reverse proxy answered instead.
    return new ApiError(response.status, {
      code: 'proxy',
      message: `The server answered with error ${response.status}.`,
      hint: 'The app may be restarting. Try again in a moment.',
    })
  }
}
