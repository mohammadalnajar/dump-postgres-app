import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import { AppError } from './errors.ts'

// OWASP's recommended scrypt setting with 64 MB: slow for an attacker, about 0.2 s here.
const LOG_N = 16
const BLOCK_SIZE = 8
const PARALLEL = 2
const KEY_BYTES = 32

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
  decoy ??= hashPassword(randomBytes(16).toString('hex')).catch((error) => {
    // It fails during a rush. Kept, that would answer unknown names in another way from then on.
    decoy = undefined
    throw error
  })
  await verifyPassword(password, await decoy)
  return false
}
