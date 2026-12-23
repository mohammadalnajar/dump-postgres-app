import nodemailer from 'nodemailer'
import { AppError, errorMessage } from '../lib/errors.ts'
import { log } from '../lib/log.ts'
import type { Settings, StoredNotifications } from '../settings.ts'

const TIMEOUT = 10_000

export interface Alert {
  event: 'backup.failed' | 'backup.warning' | 'backup.recovered' | 'backup.succeeded' | 'test'
  title: string
  /** Paragraphs in plain language. */
  body: string[]
  /** Page of the app that shows more, such as "/activity/run_123". */
  path?: string
  /** Extra fields for programs that read the JSON format. */
  data?: Record<string, unknown>
}

/** Sends messages by e-mail and to a chat webhook. A message that fails never disturbs a backup. */
export class Notifier {
  readonly #settings: Settings
  readonly #title: string

  constructor(settings: Settings, title: string) {
    this.#settings = settings
    this.#title = title
  }

  /** Sends in the background and remembers a problem, which the overview then shows. */
  send(alert: Alert): void {
    const { email, webhook, onSuccess } = this.#settings.get('notifications')
    if (alert.event === 'backup.succeeded' && !onSuccess) return
    const jobs: Promise<void>[] = []
    if (email.enabled) jobs.push(this.sendEmail(email, alert))
    if (webhook.enabled && webhook.url) jobs.push(this.sendWebhook(webhook, alert))
    if (jobs.length === 0) return
    void Promise.allSettled(jobs).then((results) => {
      const failed = results.filter((result) => result.status === 'rejected')
      if (failed.length === 0) return this.#settings.removeText('notification-problem')
      const reason = failed.map((result) => errorMessage(result.reason)).join(' ')
      log.error('could not send a notification', { event: alert.event, reason })
      this.#settings.setText('notification-problem', reason)
    })
  }

  get problem(): string | null {
    return this.#settings.getText('notification-problem') ?? null
  }

  async sendEmail(email: StoredNotifications['email'], alert: Alert): Promise<void> {
    const transport = nodemailer.createTransport({
      host: email.host,
      port: email.port,
      secure: email.security === 'tls',
      requireTLS: email.security === 'starttls',
      ignoreTLS: email.security === 'none',
      auth: email.username ? { user: email.username, pass: email.password ?? '' } : undefined,
      connectionTimeout: TIMEOUT,
      greetingTimeout: TIMEOUT,
      socketTimeout: TIMEOUT * 2,
      disableFileAccess: true,
      disableUrlAccess: true,
    })
    try {
      await transport.sendMail({
        from: email.from,
        to: email.to,
        subject: `[${this.#title}] ${alert.title}`,
        text: [...alert.body, ...this.#link(alert)].join('\n\n'),
        headers: { 'Auto-Submitted': 'auto-generated' },
      })
    } catch (error) {
      throw emailProblem(error, email)
    } finally {
      transport.close()
    }
  }

  async sendWebhook(webhook: StoredNotifications['webhook'], alert: Alert): Promise<void> {
    if (!webhook.url) throw new AppError(422, 'webhook', 'No webhook address is saved.')
    let response: Response
    try {
      response = await fetch(webhook.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(this.#payload(webhook.style, alert)),
        redirect: 'manual',
        signal: AbortSignal.timeout(TIMEOUT),
      })
    } catch (error) {
      const cause = ((error as Error).cause ?? error) as NodeJS.ErrnoException
      const reason =
        cause.name === 'TimeoutError' ? 'there was no answer in time' : (cause.code ?? cause.message)
      throw new AppError(502, 'webhook', `The webhook could not be reached: ${reason}.`, { cause: error })
    }
    await response.body?.cancel()
    if (!response.ok) {
      throw new AppError(502, 'webhook', `The webhook answered with error ${response.status}.`, {
        hint: 'Copy the address again from Slack, Discord or your own service.',
      })
    }
  }

  #payload(style: StoredNotifications['webhook']['style'], alert: Alert): unknown {
    const text = [...alert.body, ...this.#link(alert)].join('\n')
    if (style === 'slack') return { text: `*${escapeSlack(alert.title)}*\n${escapeSlack(text)}` }
    if (style === 'discord') {
      // Without this list, a database called "@everyone" would wake up a whole server.
      return { content: `**${alert.title}**\n${text}`.slice(0, 1900), allowed_mentions: { parse: [] } }
    }
    return {
      event: alert.event,
      title: alert.title,
      text: alert.body.join('\n'),
      url: this.#link(alert)[0] ?? null,
      at: new Date().toISOString(),
      ...alert.data,
    }
  }

  /** The address people use for the app is remembered when they sign in. */
  #link(alert: Alert): string[] {
    const address = this.#settings.getText('public-address')
    return address && alert.path ? [`${address}${alert.path}`] : []
  }
}

const escapeSlack = (text: string) =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')

function emailProblem(error: unknown, email: StoredNotifications['email']): AppError {
  const { code, message, syscall } = error as NodeJS.ErrnoException
  const fail = (text: string, hint?: string) => new AppError(502, 'email', text, { hint, cause: error })
  const TLS_HINT = 'Port 465 needs “TLS”, port 587 needs “STARTTLS”.'
  if (code === 'EAUTH') {
    return fail(
      'The mail server refused the username or password.',
      'Gmail, Outlook and iCloud need an app password instead of your normal one.',
    )
  }
  if (code === 'EDNS') return fail(`The mail server “${email.host}” cannot be found.`)
  if (code === 'EENVELOPE') return fail(`The mail server refused an address: ${message.slice(0, 200)}`)
  if (/certificate|self-signed|altnames/i.test(message)) {
    return fail(
      `The certificate of the mail server could not be verified: ${message.slice(0, 200)}`,
      'Use the host name that is written in the certificate.',
    )
  }
  if (code === 'ETLS' || /SSL routines|TLS handshake/.test(message)) {
    return fail('The mail server did not offer encryption in the expected way.', TLS_HINT)
  }
  // The library uses one code for everything that goes wrong with a connection.
  if (syscall === 'connect' || code === 'ETIMEDOUT' || code === 'ECONNECTION') {
    return fail(
      `There is no connection to the mail server at ${email.host}:${email.port}.`,
      'Check the port. Many hosting providers block outgoing mail on port 25, and some on 465 and 587 too.',
    )
  }
  return fail(`The mail could not be sent: ${message.slice(0, 200)}`, TLS_HINT)
}
