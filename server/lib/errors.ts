/** An error that is safe to show to the person using the app. */
export class AppError extends Error {
  readonly status: number
  readonly code: string
  readonly hint?: string
  readonly fields?: Record<string, string>

  constructor(
    status: number,
    code: string,
    message: string,
    extra: { hint?: string; fields?: Record<string, string>; cause?: unknown } = {},
  ) {
    super(message, { cause: extra.cause })
    this.name = 'AppError'
    this.status = status
    this.code = code
    this.hint = extra.hint
    this.fields = extra.fields
  }
}

export const notFound = (what: string) => new AppError(404, 'not-found', `${what} was not found.`)

/** What went wrong, and what to do about it when that is known. */
export function errorMessage(error: unknown): string {
  if (error instanceof AppError && error.hint) return `${error.message} ${error.hint}`
  return error instanceof Error ? error.message : String(error)
}
