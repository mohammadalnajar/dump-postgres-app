import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto'
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const PREFIX = 'v1.'
const NONCE_BYTES = 12
const TAG_BYTES = 16

/**
 * Encrypts secrets before they are written to the database (AES-256-GCM).
 *
 * Every value is tied to a context such as "database:db_123:password". A sealed
 * value that is copied to another record fails to open instead of leaking there.
 */
export class SecretBox {
  readonly #key: Buffer

  constructor(key: Buffer) {
    if (key.length !== 32) throw new Error('The encryption key must be 32 bytes.')
    this.#key = key
  }

  seal(plaintext: string, context: string): string {
    const nonce = randomBytes(NONCE_BYTES)
    const cipher = createCipheriv('aes-256-gcm', this.#key, nonce)
    cipher.setAAD(Buffer.from(context, 'utf8'))
    const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
    return PREFIX + Buffer.concat([nonce, body, cipher.getAuthTag()]).toString('base64url')
  }

  open(sealed: string, context: string): string {
    if (!sealed.startsWith(PREFIX)) throw new Error('Unknown secret format.')
    const data = Buffer.from(sealed.slice(PREFIX.length), 'base64url')
    if (data.length < NONCE_BYTES + TAG_BYTES) throw new Error('The secret is damaged.')
    const decipher = createDecipheriv('aes-256-gcm', this.#key, data.subarray(0, NONCE_BYTES), {
      authTagLength: TAG_BYTES,
    })
    decipher.setAAD(Buffer.from(context, 'utf8'))
    decipher.setAuthTag(data.subarray(data.length - TAG_BYTES))
    const body = data.subarray(NONCE_BYTES, data.length - TAG_BYTES)
    return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8')
  }

  /** Identifies the key without revealing it, to notice a swapped or lost key at start-up. */
  fingerprint(): string {
    return createHmac('sha256', this.#key).update('postgres-backup key check').digest('base64url')
  }
}

export interface MasterKey {
  key: Buffer
  source: 'environment' | 'file'
}

/**
 * Finds the master key: from the environment when it is set there, otherwise
 * from data/secret.key, which is created on the first start and never again.
 */
export function loadMasterKey(dataDir: string, fromEnv: string | undefined, isNew: boolean): MasterKey {
  if (fromEnv) return { key: parseKey(fromEnv), source: 'environment' }
  const path = join(dataDir, 'secret.key')
  if (existsSync(path)) return { key: parseKey(readFileSync(path, 'utf8')), source: 'file' }
  if (!isNew) throw new Error(`data/secret.key is gone. Put it back from your copy. ${WITHOUT_KEY}`)
  const key = randomBytes(32)
  writeFileSync(path, `${key.toString('hex')}\n`, { mode: 0o600, flag: 'wx' })
  chmodSync(path, 0o600)
  return { key, source: 'file' }
}

/** What to do when nobody has the key any more. */
export const WITHOUT_KEY =
  'Without a copy, move the data folder away and start again with an empty one: the app finds your backup files again, and you add the databases once more.'

function parseKey(text: string): Buffer {
  const value = text.trim()
  if (/^[0-9a-f]{64}$/i.test(value)) return Buffer.from(value, 'hex')
  const decoded = Buffer.from(value, 'base64')
  if (/^[A-Za-z0-9+/_-]{43}=?$/.test(value) && decoded.length === 32) return decoded
  throw new Error(
    'The encryption key must be 32 random bytes as 64 hex characters. Create one with: openssl rand -hex 32',
  )
}

export const sha256 = (value: string | Buffer): string =>
  createHash('sha256').update(value).digest('base64url')

/** Compares two strings without leaking how much of them matched. */
export function safeEqual(a: string, b: string): boolean {
  return timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest())
}

export const randomToken = (bytes = 32): string => randomBytes(bytes).toString('base64url')
