const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 50 } as const
export type LogLevel = keyof typeof LEVELS
export const LOG_LEVELS = Object.keys(LEVELS) as LogLevel[]

let threshold: number = LEVELS.info

export function setLogLevel(level: LogLevel): void {
  threshold = LEVELS[level]
}

function write(level: LogLevel, message: string, detail?: Record<string, unknown>): void {
  if (LEVELS[level] < threshold) return
  const fields = Object.entries(detail ?? {})
    .filter(([, value]) => value !== undefined && value !== null)
    // JSON.stringify keeps a value on one line, so nothing can forge a second log entry.
    .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
    .join(' ')
  const line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} ${message}${fields ? ` ${fields}` : ''}`
  if (level === 'error' || level === 'warn') console.error(line)
  else console.log(line)
}

export const log = {
  debug: (message: string, detail?: Record<string, unknown>) => write('debug', message, detail),
  info: (message: string, detail?: Record<string, unknown>) => write('info', message, detail),
  warn: (message: string, detail?: Record<string, unknown>) => write('warn', message, detail),
  error: (message: string, detail?: Record<string, unknown>) => write('error', message, detail),
}
