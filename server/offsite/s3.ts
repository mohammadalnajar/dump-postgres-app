import { createHash, randomUUID } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { type FileHandle, open } from 'node:fs/promises'
import { Readable, Transform, type TransformCallback } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream } from 'node:stream/web'
import { AwsClient } from 'aws4fetch'
import { AppError } from '../lib/errors.ts'

const PART_BYTES = 16 * 1024 * 1024
const PARALLEL_PARTS = 3
/** The code of an error that is about the storage as a whole, and not about one request. */
export const UNAVAILABLE = 'offsite-unavailable'
/** S3 allows 10,000 parts. Larger files get larger parts. */
const MOST_PARTS = 9000
const REQUEST_TIMEOUT = 60_000
const PART_TIMEOUT = 15 * 60_000

export interface S3Settings {
  endpoint: string
  region: string
  bucket: string
  prefix: string
  accessKeyId: string
  secretAccessKey: string
}

export interface TransferOptions {
  signal?: AbortSignal
  onProgress?: (fraction: number) => void
}

interface Call {
  query?: Record<string, string>
  body?: Buffer
  signal?: AbortSignal
  timeoutMs?: number
  /** Statuses besides 2xx that the caller handles. */
  accept?: number[]
}

/**
 * Off-site storage that speaks the S3 protocol: AWS, Cloudflare R2, Backblaze
 * B2, Hetzner, MinIO and others. Every request body is signed together with its
 * checksum, so the storage refuses data that was damaged on the way.
 */
export class S3 {
  readonly #client: AwsClient
  readonly #base: string
  readonly #prefix: string
  readonly #bucket: string

  constructor(settings: S3Settings) {
    this.#client = new AwsClient({
      accessKeyId: settings.accessKeyId,
      secretAccessKey: settings.secretAccessKey,
      service: 's3',
      region: settings.region,
      retries: 4,
      initRetryMs: 500,
    })
    this.#bucket = settings.bucket
    this.#base = `${settings.endpoint.replace(/\/+$/, '')}/${encodeURIComponent(settings.bucket)}`
    this.#prefix = settings.prefix.split('/').filter(Boolean).join('/')
  }

  /** The full name of an object, with the configured folder in front. */
  key(path: string): string {
    return this.#prefix ? `${this.#prefix}/${path}` : path
  }

  async putFile(key: string, path: string, options: TransferOptions = {}): Promise<void> {
    const file = await open(path, 'r')
    try {
      const { size } = await file.stat()
      if (size <= PART_BYTES) {
        await this.#call('PUT', key, {
          body: await readAt(file, 0, size),
          signal: options.signal,
          timeoutMs: PART_TIMEOUT,
        })
        options.onProgress?.(1)
      } else {
        await this.#putParts(key, file, size, options)
      }
      await this.#checkSize(key, size, options.signal)
    } finally {
      await file.close()
    }
  }

  async putText(key: string, text: string, signal?: AbortSignal): Promise<void> {
    await this.#call('PUT', key, { body: Buffer.from(text), signal })
  }

  async getText(key: string, signal?: AbortSignal): Promise<string> {
    return (await this.#call('GET', key, { signal })).text()
  }

  /** Opens an object for reading, to pass it on. */
  async open(key: string, signal?: AbortSignal): Promise<{ body: Readable; sizeBytes: number | null }> {
    const response = await this.#call('GET', key, { signal, timeoutMs: 24 * 3_600_000 })
    const length = response.headers.get('content-length')
    return {
      body: Readable.fromWeb(response.body as ReadableStream<Uint8Array>),
      sizeBytes: length === null ? null : Number(length),
    }
  }

  /** Downloads an object to a new file and returns its size and checksum. */
  async getFile(
    key: string,
    path: string,
    options: TransferOptions = {},
  ): Promise<{ sizeBytes: number; sha256: string }> {
    const response = await this.#call('GET', key, { signal: options.signal, timeoutMs: 24 * 3_600_000 })
    const total = Number(response.headers.get('content-length') ?? 0)
    const hash = createHash('sha256')
    let sizeBytes = 0
    const meter = new Transform({
      transform(chunk: Buffer, _encoding, callback: TransformCallback) {
        sizeBytes += chunk.length
        hash.update(chunk)
        if (total > 0) options.onProgress?.(sizeBytes / total)
        callback(null, chunk)
      },
    })
    try {
      await pipeline(
        Readable.fromWeb(response.body as ReadableStream<Uint8Array>),
        meter,
        createWriteStream(path, { flags: 'wx', mode: 0o600 }),
        { signal: options.signal },
      )
    } catch (error) {
      options.signal?.throwIfAborted()
      throw networkProblem(error)
    }
    return { sizeBytes, sha256: hash.digest('hex') }
  }

  async exists(key: string, signal?: AbortSignal): Promise<boolean> {
    return (await this.#call('HEAD', key, { signal, accept: [404] })).status !== 404
  }

  async remove(key: string, signal?: AbortSignal): Promise<void> {
    await this.#call('DELETE', key, { signal, accept: [404] })
  }

  /** All object names below the configured folder. */
  async list(signal?: AbortSignal): Promise<string[]> {
    const keys: string[] = []
    let token: string | undefined
    do {
      const query: Record<string, string> = { 'list-type': '2' }
      if (this.#prefix) query.prefix = `${this.#prefix}/`
      if (token) query['continuation-token'] = token
      const text = await (await this.#call('GET', '', { query, signal })).text()
      for (const [, key] of text.matchAll(/<Key>([^<]*)<\/Key>/g)) keys.push(unescapeXml(key!))
      token = element(text, 'NextContinuationToken')
    } while (token)
    return keys
  }

  /** Writes, reads and deletes a small file. A key that may not delete is fine, and safer. */
  async test(signal?: AbortSignal): Promise<{ canDelete: boolean }> {
    const key = this.key(`connection-test-${randomUUID()}.txt`)
    const text = 'This file tests the connection of Postgres Backup. It can be deleted.\n'
    await this.putText(key, text, signal)
    if ((await this.getText(key, signal)) !== text) {
      throw new AppError(502, 'offsite', 'The storage returned something else than what was written.')
    }
    const response = await this.#call('DELETE', key, { signal, accept: [403] })
    return { canDelete: response.status !== 403 }
  }

  async #putParts(key: string, file: FileHandle, size: number, options: TransferOptions): Promise<void> {
    const partBytes = Math.max(PART_BYTES, Math.ceil(size / MOST_PARTS))
    const count = Math.ceil(size / partBytes)
    const begun = await (
      await this.#call('POST', key, { query: { uploads: '' }, signal: options.signal })
    ).text()
    const uploadId = element(begun, 'UploadId')
    if (!uploadId) throw new AppError(502, 'offsite', 'The storage did not accept a large upload.')

    const stop = new AbortController()
    const signal = options.signal ? AbortSignal.any([options.signal, stop.signal]) : stop.signal
    const tags: string[] = []
    let next = 0
    let sent = 0
    const worker = async () => {
      while (next < count) {
        const index = next++
        const start = index * partBytes
        const body = await readAt(file, start, Math.min(partBytes, size - start))
        const query = { partNumber: String(index + 1), uploadId }
        const response = await this.#call('PUT', key, { query, body, signal, timeoutMs: PART_TIMEOUT })
        tags[index] = response.headers.get('etag') ?? ''
        sent += body.length
        options.onProgress?.(sent / size)
      }
    }
    try {
      await Promise.all(Array.from({ length: PARALLEL_PARTS }, worker))
      const parts = tags.map(
        (tag, index) => `<Part><PartNumber>${index + 1}</PartNumber><ETag>${escapeXml(tag)}</ETag></Part>`,
      )
      const body = Buffer.from(`<CompleteMultipartUpload>${parts.join('')}</CompleteMultipartUpload>`)
      const done = await this.#call('POST', key, {
        query: { uploadId },
        body,
        signal,
        timeoutMs: PART_TIMEOUT,
      })
      // S3 can answer "200 OK" and still report an error in the text.
      const text = await done.text()
      if (text.includes('<Error>')) throw refusal(500, text, this.#bucket)
    } catch (error) {
      stop.abort(error)
      // Otherwise the parts stay in the bucket, invisible but not free of charge.
      await this.#call('DELETE', key, { query: { uploadId }, accept: [404] }).catch(() => {})
      throw error
    }
  }

  async #checkSize(key: string, size: number, signal?: AbortSignal): Promise<void> {
    const response = await this.#call('HEAD', key, { signal })
    const stored = Number(response.headers.get('content-length'))
    if (stored !== size) {
      throw new AppError(502, 'offsite', `The off-site copy has ${stored} bytes instead of ${size}.`)
    }
  }

  async #call(method: string, key: string, call: Call = {}): Promise<Response> {
    const url = new URL(key ? `${this.#base}/${encodeKey(key)}` : this.#base)
    for (const [name, value] of Object.entries(call.query ?? {})) url.searchParams.set(name, value)
    const timeout = AbortSignal.timeout(call.timeoutMs ?? REQUEST_TIMEOUT)
    let response: Response
    try {
      response = await this.#client.fetch(url.href, {
        method,
        body: call.body as Uint8Array<ArrayBuffer> | undefined,
        headers: {
          'X-Amz-Content-Sha256': createHash('sha256')
            .update(call.body ?? '')
            .digest('hex'),
        },
        redirect: 'manual',
        signal: call.signal ? AbortSignal.any([call.signal, timeout]) : timeout,
      })
    } catch (error) {
      call.signal?.throwIfAborted()
      throw networkProblem(error)
    }
    if (response.ok || call.accept?.includes(response.status)) return response
    throw refusal(response.status, await response.text().catch(() => ''), this.#bucket)
  }
}

async function readAt(file: FileHandle, position: number, length: number): Promise<Buffer> {
  const buffer = Buffer.allocUnsafe(length)
  let filled = 0
  while (filled < length) {
    const { bytesRead } = await file.read(buffer, filled, length - filled, position + filled)
    if (bytesRead === 0) throw new Error('The file became shorter while it was being uploaded.')
    filled += bytesRead
  }
  return buffer
}

const encodeKey = (key: string) =>
  key
    .split('/')
    .map((part) =>
      encodeURIComponent(part).replace(
        /[!'()*]/g,
        (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
      ),
    )
    .join('/')

const element = (xml: string, name: string): string | undefined => {
  const found = new RegExp(`<${name}>([^<]*)</${name}>`).exec(xml)?.[1]
  return found ? unescapeXml(found) : undefined
}

const XML_NAMES: Record<string, string> = { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' }

/** Servers write special characters in different ways: ' can come back as &apos; or &#39; or &#x27; */
export const unescapeXml = (text: string) =>
  text.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|(\w+));/gi, (all, hex, decimal, name) =>
    name ? (XML_NAMES[name] ?? all) : String.fromCodePoint(hex ? Number.parseInt(hex, 16) : Number(decimal)),
  )
const escapeXml = (text: string) =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')

function refusal(status: number, body: string, bucket: string): AppError {
  const code = element(body, 'Code') ?? ''
  const kind = status >= 500 ? UNAVAILABLE : 'offsite'
  const fail = (message: string, hint?: string) => new AppError(502, kind, message, { hint })
  switch (code) {
    case 'InvalidAccessKeyId':
      return fail(
        'The storage does not know this access key.',
        'Check the access key ID, and that the endpoint belongs to the same provider.',
      )
    case 'SignatureDoesNotMatch':
      return fail('The storage refused the signature.', 'Check the secret key and the region.')
    case 'NoSuchBucket':
      return fail(
        `There is no bucket called “${bucket}”.`,
        'Create it with your provider first. The app does not create buckets.',
      )
    case 'NoSuchKey':
      return fail('The off-site copy no longer exists in the bucket.')
    case 'InvalidObjectState':
      return fail(
        'The storage has moved this file to its archive, where it cannot be read.',
        'Take it out of the archive with your provider first. That can take some hours.',
      )
    case 'RequestTimeTooSkewed':
      return fail(
        'The clock of this server is wrong, so the storage refuses its requests.',
        'Turn on time synchronisation (NTP).',
      )
    case 'PermanentRedirect':
    case 'AuthorizationHeaderMalformed':
      return fail('The bucket is in another region.', 'Check the endpoint and the region.')
  }
  if (status === 403) {
    return fail(
      'The storage does not allow this.',
      'The access key needs permission to read and write objects in this bucket.',
    )
  }
  if (status === 404)
    return fail('The off-site copy or the bucket was not found.', 'Check the endpoint and the bucket name.')
  if (status >= 300 && status < 400)
    return fail('The storage answered with a redirect.', 'Check the endpoint and the region.')
  const detail = element(body, 'Message') ?? code
  return fail(`The storage answered with error ${status}${detail ? `: ${detail.slice(0, 200)}` : '.'}`)
}

function networkProblem(error: unknown): AppError {
  const cause = ((error as Error).cause ?? error) as NodeJS.ErrnoException
  const reason =
    cause.name === 'TimeoutError'
      ? 'it did not answer in time'
      : cause.code === 'ENOTFOUND'
        ? 'its address cannot be found'
        : cause.code === 'ECONNREFUSED'
          ? 'nothing accepts connections there'
          : (cause.message ?? String(cause)).slice(0, 200)
  return new AppError(502, UNAVAILABLE, `The off-site storage could not be reached: ${reason}.`, {
    hint: 'Check the endpoint, and that this server may connect to it.',
    cause: error,
  })
}
