import { type ChildProcess, spawn } from 'node:child_process'
import { join } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { finished } from 'node:stream/promises'
import type { PgEnv } from './connection.ts'
import type { PgTools } from './tools.ts'

const KILL_AFTER = 5000
const KEEP_STDERR = 64 * 1024

export interface PgCall {
  tools: PgTools
  program: 'pg_dump' | 'pg_restore' | 'psql' | 'initdb' | 'postgres'
  args: string[]
  env: PgEnv
  input?: Readable | string
  signal?: AbortSignal
  onLine?: (line: string) => void
  /** Run as another user. Only possible when the app itself runs as root. */
  user?: { uid: number; gid: number }
}

/** A PostgreSQL program ended with an error. `stderr` holds the end of what it said. */
export class PgProcessError extends Error {
  readonly program: string
  readonly exitCode: number | null
  readonly stderr: string
  /** What ended the program, when it did not end by itself. */
  readonly signal: NodeJS.Signals | null

  constructor(
    program: string,
    exitCode: number | null,
    stderr: string,
    signal: NodeJS.Signals | null = null,
  ) {
    super(stderr.trim() || `${program} stopped with ${signal ?? `exit code ${exitCode}`}`)
    this.name = 'PgProcessError'
    this.program = program
    this.exitCode = exitCode
    this.stderr = stderr
    this.signal = signal
  }
}

export interface PgProcess {
  child: ChildProcess
  stdout: Readable
  /** The stream given as input, which the caller passes to feed(). */
  input: Readable | undefined
  /** Settles when the program has ended: resolves on exit code 0, rejects otherwise. */
  done: Promise<{ stderr: string }>
}

/** Starts a program without a shell, with nothing but the given environment. */
export function startPg(call: PgCall): PgProcess {
  const { program, signal } = call
  signal?.throwIfAborted()
  const child = spawn(join(call.tools.dir, program), call.args, {
    env: call.env,
    uid: call.user?.uid,
    gid: call.user?.gid,
    stdio: [call.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
  })

  let killTimer: NodeJS.Timeout | undefined
  const stop = () => {
    child.kill('SIGTERM')
    killTimer = setTimeout(() => child.kill('SIGKILL'), KILL_AFTER)
  }
  signal?.addEventListener('abort', stop, { once: true })

  let stderr = ''
  let unfinished = ''
  child.stderr!.setEncoding('utf8').on('data', (text: string) => {
    stderr = (stderr + text).slice(-KEEP_STDERR)
    if (!call.onLine) return
    const lines = (unfinished + text).split('\n')
    unfinished = lines.pop() ?? ''
    for (const line of lines) call.onLine(line)
  })

  const done = new Promise<{ stderr: string }>((resolve, reject) => {
    // Without this handler a missing program would take the whole app down.
    child.once('error', reject)
    child.once('close', (code, endedBy) => {
      clearTimeout(killTimer)
      signal?.removeEventListener('abort', stop)
      if (unfinished) call.onLine?.(unfinished)
      if (signal?.aborted) reject(signal.reason)
      else if (code === 0) resolve({ stderr })
      else reject(new PgProcessError(program, code, stderr, endedBy))
    })
  })
  // The caller awaits `done` later; until then a failure must not count as unhandled.
  done.catch(() => {})

  if (typeof call.input === 'string') {
    child.stdin!.on('error', () => {})
    child.stdin!.end(call.input)
  }
  const input = typeof call.input === 'string' ? undefined : call.input
  return { child, stdout: child.stdout!, input, done }
}

/**
 * Copies a stream to a program. The program may stop reading early, as
 * pg_restore does after the last table, and that is not an error. With
 * `readAll` the source is still read to its end, so that a checksum over it
 * covers the whole file.
 */
export async function feed(source: Readable, stdin: Writable, readAll = false): Promise<void> {
  let open = true
  let wake = () => {}
  const close = () => {
    open = false
    wake()
  }
  stdin.on('error', close).on('close', close)
  stdin.on('drain', () => wake())
  for await (const chunk of source) {
    if (!open && !readAll) return
    if (open && !stdin.write(chunk)) {
      await new Promise<void>((resolve) => {
        wake = resolve
        if (!open) resolve()
      })
    }
  }
  if (open) stdin.end()
}

/** Runs a program that reads `input` and prints little. Returns what it printed. */
export async function runPg(call: PgCall): Promise<{ stdout: string; stderr: string }> {
  const { child, stdout, done } = startPg(call)
  let output = ''
  stdout.setEncoding('utf8').on('data', (text: string) => {
    output += text
  })
  const feeding =
    call.input && typeof call.input !== 'string' ? feed(call.input, child.stdin!) : Promise.resolve()
  const [fed, ended] = await Promise.allSettled([feeding, done, finished(stdout).catch(() => {})])
  // A broken input (a damaged file, for instance) explains more than the program's complaint about it.
  if (fed.status === 'rejected') throw fed.reason
  if (ended.status === 'rejected') throw ended.reason
  return { stdout: output, stderr: ended.value.stderr }
}
