import { randomBytes } from 'node:crypto'

// No vowels and no look-alikes, so an id never spells a word and is easy to read out loud.
const ALPHABET = '23456789bcdfghjkmnpqrstvwxz'

function randomText(length: number): string {
  let out = ''
  while (out.length < length) {
    for (const byte of randomBytes(length * 2)) {
      // Reject the uneven tail so that every character is equally likely.
      if (byte < 256 - (256 % ALPHABET.length)) out += ALPHABET[byte % ALPHABET.length]
      if (out.length === length) break
    }
  }
  return out
}

export type IdPrefix = 'usr' | 'ses' | 'db' | 'sch' | 'run' | 'bak'

export const newId = (prefix: IdPrefix): string => `${prefix}_${randomText(14)}`

/** A code people may have to type, grouped for readability: "xk4p-9mzt-…". */
export const newCode = (groups: number, size = 4): string =>
  Array.from({ length: groups }, () => randomText(size)).join('-')
