export const MIN_PASSWORD_LENGTH = 12

const COMMON = [
  'password',
  'admin',
  'changeme',
  'letmein',
  'welcome',
  'qwerty',
  'postgres',
  'secret',
  'default',
]

/** Returns what is wrong with a new password, or null when it is fine. */
export function passwordProblem(password: string, username = ''): string | null {
  if (password.length < MIN_PASSWORD_LENGTH) return `Use at least ${MIN_PASSWORD_LENGTH} characters.`
  if (password.length > 256) return 'Use at most 256 characters.'
  const lower = password.toLowerCase()
  if (new Set(lower).size < 5) return 'Use more than a few different characters.'
  if (username.length >= 4 && lower.includes(username.toLowerCase())) return 'Do not use your username in it.'
  const letters = lower.replace(/[^a-z]/g, '')
  if (COMMON.some((word) => letters === word || letters === word.repeat(2))) {
    return 'This is a well-known password with digits added. Choose another.'
  }
  return null
}
