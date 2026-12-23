import { Readable } from 'node:stream'
import type { ReadableStream } from 'node:stream/web'
import * as age from 'age-encryption'
import { AppError } from '../lib/errors.ts'

/**
 * Backups are encrypted in the open "age" format. That way they can also be
 * opened without this app: `age --decrypt -i key.txt backup.dump.age`.
 */

export async function newIdentity(): Promise<{ identity: string; recipient: string }> {
  // The hybrid key type also resists future quantum computers. Needs age 1.3 or newer.
  const identity = await age.generateHybridIdentity()
  return { identity, recipient: await age.identityToRecipient(identity) }
}

export async function encryptStream(source: Readable, recipient: string): Promise<Readable> {
  const encrypter = new age.Encrypter()
  encrypter.addRecipient(recipient)
  const encrypted = await encrypter.encrypt(Readable.toWeb(source) as globalThis.ReadableStream<Uint8Array>)
  return Readable.fromWeb(encrypted as ReadableStream<Uint8Array>)
}

export async function decryptStream(source: Readable, identity: string | null): Promise<Readable> {
  if (!identity) {
    throw new AppError(409, 'no-key', 'This backup is encrypted, and its key is not on this server.', {
      hint: 'Open it with the recovery key you saved: age --decrypt -i key.txt <file>',
    })
  }
  const decrypter = new age.Decrypter()
  decrypter.addIdentity(identity)
  try {
    const plain = await decrypter.decrypt(Readable.toWeb(source) as globalThis.ReadableStream<Uint8Array>)
    return Readable.fromWeb(plain as ReadableStream<Uint8Array>)
  } catch (error) {
    source.destroy()
    throw new AppError(422, 'cannot-decrypt', 'This backup cannot be decrypted with the current key.', {
      hint: 'It was encrypted with another key, or the file is damaged.',
      cause: error,
    })
  }
}
