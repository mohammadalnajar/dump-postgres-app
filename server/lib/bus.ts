import type { LiveEvent } from '../../shared/types.ts'

type Listener = (event: LiveEvent) => void

/** Tells every open browser tab what has just changed. */
export class Bus {
  readonly #listeners = new Set<Listener>()

  emit(event: LiveEvent): void {
    for (const listener of this.#listeners) listener(event)
  }

  subscribe(listener: Listener): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  get size(): number {
    return this.#listeners.size
  }
}
