import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import { AppError } from './errors.ts'

// OWASP's recommended scrypt setting with 64 MB: slow for an attacker, about 0.2 s here.
const LOG_N = 16
const BLOCK_SIZE = 8
const PARALLEL = 2
const KEY_BYTES = 32

export const MIN_PASSWORD_LENGTH = 12

const LONGEST_QUEUE = 20

let queue: Promise<unknown> = Promise.resolve()
let waiting = 0

/** Hashing costs 64 MB, so it runs one at a time: a flood of logins cannot exhaust memory. */
function oneAtATime<T>(job: () => Promise<T>): Promise<T> {
  if (waiting >= LONGEST_QUEUE) {
    throw new AppError(503, 'busy', 'Too many people are signing in at the same time. Try again in a moment.')
  }
  waiting++
  const result = queue.then(job, job).finally(() => waiting--)
  queue = result.catch(() => {})
  return result
}

function derive(password: string, salt: Buffer, logN: number, r: number, p: number): Promise<Buffer> {
  const N = 2 ** logN
  return new Promise((resolve, reject) => {
    scrypt(password.normalize('NFKC'), salt, KEY_BYTES, { N, r, p, maxmem: 256 * N * r }, (error, key) =>
      error ? reject(error) : resolve(key),
    )
  })
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16)
  const key = await oneAtATime(() => derive(password, salt, LOG_N, BLOCK_SIZE, PARALLEL))
  return ['scrypt', LOG_N, BLOCK_SIZE, PARALLEL, salt.toString('base64url'), key.toString('base64url')].join(
    '$',
  )
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, logN, r, p, salt, expected] = stored.split('$')
  if (scheme !== 'scrypt' || !salt || !expected) return false
  const want = Buffer.from(expected, 'base64url')
  const key = await oneAtATime(() =>
    derive(password, Buffer.from(salt, 'base64url'), Number(logN), Number(r), Number(p)),
  )
  return want.length === key.length && timingSafeEqual(want, key)
}

let decoy: Promise<string> | undefined

/** Spends the same time as a real check, so a missing username cannot be told from a wrong password. */
export async function wasteTime(password: string): Promise<false> {
  decoy ??= hashPassword(randomBytes(16).toString('hex'))
  await verifyPassword(password, await decoy)
  return false
}

const COMMON = [
  'password',
  'admin',
  'changeme',
  'letmein',
  'welcome',
  'qwerty',
  'postgres',
  'secret',
  'default',
]

/** Returns what is wrong with a new password, or null when it is fine. */
export function passwordProblem(password: string, username = ''): string | null {
  if (password.length < MIN_PASSWORD_LENGTH) return `Use at least ${MIN_PASSWORD_LENGTH} characters.`
  if (password.length > 256) return 'Use at most 256 characters.'
  const lower = password.toLowerCase()
  if (new Set(lower).size < 5) return 'Use more than a few different characters.'
  if (username.length >= 4 && lower.includes(username.toLowerCase())) return 'Do not use your username in it.'
  const letters = lower.replace(/[^a-z]/g, '')
  if (COMMON.some((word) => letters === word || letters === word.repeat(2))) {
    return 'This is a well-known password with digits added. Choose another.'
  }
  return null
}
