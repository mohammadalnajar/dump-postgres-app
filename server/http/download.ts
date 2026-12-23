import { createReadStream, existsSync } from 'node:fs'
import { basename } from 'node:path'
import { Readable } from 'node:stream'
import type { BackupRow } from '../data/backups.ts'
import { requireOffsite } from '../jobs/copy.ts'
import { AppError } from '../lib/errors.ts'
import { decryptStream } from '../pg/encryption.ts'
import type { Services } from '../services.ts'
import type { Ctx } from './request.ts'

/**
 * Sends a backup to the browser. Encrypted ones are decrypted on the way,
 * unless the file is asked for as it is stored.
 */
export async function sendBackup(
  c: Ctx,
  services: Services,
  row: BackupRow,
  asStored: boolean,
): Promise<Response> {
  const { backups, settings } = services
  const decrypt = row.encrypted === 1 && !asStored
  const name = decrypt ? basename(row.path).replace(/\.age$/, '') : basename(row.path)
  const headers = new Headers({
    'Content-Type': 'application/octet-stream',
    'Content-Disposition': disposition(name),
    'Cache-Control': 'private, no-store',
  })

  // HEAD only asks for the headers. Nobody would read a file that is opened for it, or close it.
  const headersOnly = c.req.method === 'HEAD'
  const path = backups.file(row)
  if (row.local === 1 && !existsSync(path)) {
    throw new AppError(410, 'file-gone', 'The file of this backup no longer exists.')
  }
  if (row.local === 0) {
    if (!row.offsite_key) throw new AppError(410, 'file-gone', 'The file of this backup no longer exists.')
    if (headersOnly) return new Response(null, { headers })
    const { body, sizeBytes } = await requireOffsite(services).open(row.offsite_key, c.req.raw.signal)
    if (!decrypt && sizeBytes !== null) headers.set('Content-Length', String(sizeBytes))
    return answer(decrypt ? await decryptStream(body, settings.identities()) : body, 200, headers)
  }
  if (decrypt && headersOnly) return new Response(null, { headers })
  if (decrypt) return answer(await decryptStream(createReadStream(path), settings.identities()), 200, headers)

  // Only a file that is sent as it is can be continued after an interruption.
  const etag = `"${row.sha256 ?? `${row.id}-${row.size_bytes}`}"`
  headers.set('Accept-Ranges', 'bytes')
  headers.set('ETag', etag)
  const wanted =
    c.req.header('if-range') && c.req.header('if-range') !== etag ? undefined : c.req.header('range')
  const range = parseRange(wanted, row.size_bytes)
  if (range === 'invalid') {
    headers.set('Content-Range', `bytes */${row.size_bytes}`)
    return new Response(null, { status: 416, headers })
  }
  const { start, end } = range ?? { start: 0, end: row.size_bytes - 1 }
  headers.set('Content-Length', String(Math.max(0, end - start + 1)))
  if (range) headers.set('Content-Range', `bytes ${start}-${end}/${row.size_bytes}`)
  if (row.size_bytes === 0 || headersOnly) return new Response(null, { status: range ? 206 : 200, headers })
  return answer(createReadStream(path, { start, end }), range ? 206 : 200, headers)
}

const answer = (body: Readable, status: number, headers: Headers) =>
  new Response(Readable.toWeb(body) as ReadableStream<Uint8Array>, { status, headers })

/** One range only, which is all that browsers and download managers use to continue a download. */
export function parseRange(
  header: string | undefined,
  size: number,
): { start: number; end: number } | 'invalid' | null {
  const found = /^bytes=(\d*)-(\d*)$/.exec(header ?? '')
  if (!found || (!found[1] && !found[2])) return null
  const start = found[1] ? Number(found[1]) : Math.max(0, size - Number(found[2]))
  const end = found[1] && found[2] ? Math.min(Number(found[2]), size - 1) : size - 1
  return start > end || start >= size ? 'invalid' : { start, end }
}

function disposition(name: string): string {
  const simple = name.replace(/[^\w.-]/g, '_')
  return `attachment; filename="${simple}"; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)}`
}
