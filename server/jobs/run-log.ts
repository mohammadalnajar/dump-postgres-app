import { formatBytes } from '../../shared/format.ts'

const KEEP_START = 100_000
const KEEP_END = 100_000

/** The log of one run. Very long logs keep their start and their end, where the causes are. */
export class RunLog {
  readonly #clock: Intl.DateTimeFormat
  #start: string
  #end = ''
  #dropped = 0
  #pending = ''

  constructor(timezone: string, before = '') {
    this.#start = before
    this.#clock = new Intl.DateTimeFormat('en-GB', { timeZone: timezone, timeStyle: 'medium' })
  }

  add(line: string): void {
    const text = `${this.#clock.format(Date.now())}  ${line}\n`
    this.#pending += text
    if (this.#start.length < KEEP_START) {
      this.#start += text
      return
    }
    this.#end += text
    // Cutting only now and then keeps this cheap for databases with thousands of tables.
    if (this.#end.length > KEEP_END * 2) {
      const cut = this.#end.indexOf('\n', this.#end.length - KEEP_END) + 1
      this.#dropped += cut
      this.#end = this.#end.slice(cut)
    }
  }

  text(): string {
    const gap = this.#dropped > 0 ? `\n[${formatBytes(this.#dropped)} left out here]\n\n` : ''
    return this.#start + gap + this.#end
  }

  /** What was added since the last call. */
  takeNew(): string {
    const text = this.#pending
    this.#pending = ''
    return text
  }
}
