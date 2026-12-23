import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

export const inContainer: boolean =
  existsSync('/.dockerenv') || existsSync('/run/.containerenv') || process.env.container !== undefined

export const appVersion: string = JSON.parse(
  readFileSync(resolve(import.meta.dirname, '../../package.json'), 'utf8'),
).version
