import type { LiveEvent } from '../../shared/types.ts'
import type { Services } from '../services.ts'
import type { Ctx } from './request.ts'

const HEARTBEAT = 25_000
/** A browser that stops reading is dropped before its unread events fill the memory. */
const MOST_WAITING = 1000

/** A stream of live events (server-sent events) for one browser tab. */
export function eventStream(c: Ctx, services: Services): Response {
  const { bus, db } = services
  const sessionId = c.get('session').id
  const encoder = new TextEncoder()
  let stop = () => {}
  const body = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        const send = (text: string) => {
          if ((controller.desiredSize ?? 0) < -MOST_WAITING) return stop()
          controller.enqueue(encoder.encode(text))
        }
        const unsubscribe = bus.subscribe((event: LiveEvent) => send(`data: ${JSON.stringify(event)}\n\n`))
        const timer = setInterval(() => {
          // Signing out elsewhere also has to end the streams of that session.
          if (db.get('SELECT 1 FROM sessions WHERE id = ?', sessionId)) send(': still here\n\n')
          else stop()
        }, HEARTBEAT)
        stop = () => {
          stop = () => {}
          clearInterval(timer)
          unsubscribe()
          try {
            controller.close()
          } catch {
            // The browser has already gone.
          }
        }
        c.req.raw.signal.addEventListener('abort', () => stop(), { once: true })
        send('retry: 3000\n\n')
      },
      cancel() {
        stop()
      },
    },
    { highWaterMark: 0 },
  )
  return new Response(body, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store',
      // nginx would otherwise hold events back until its buffer is full.
      'X-Accel-Buffering': 'no',
    },
  })
}
