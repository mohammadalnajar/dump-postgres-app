import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { extname, join, relative, sep } from 'node:path'
import { brotliCompressSync, constants, gzipSync } from 'node:zlib'
import type { Config } from '../config.ts'
import type { Ctx } from './request.ts'

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
}

interface Asset {
  type: string
  etag: string
  cache: string
  plain: Buffer
  br?: Buffer
  gzip?: Buffer
}

/**
 * The pages of the app. All files are read once at the start and then served
 * from memory, so no request can ever reach the file system.
 */
export class StaticFiles {
  readonly #files = new Map<string, Asset>()
  readonly #page: Asset | null

  constructor(config: Config) {
    const page = join(config.webDir, 'index.html')
    this.#page = existsSync(page)
      ? toAsset('.html', Buffer.from(withSettings(readFileSync(page, 'utf8'), config)), 'no-cache')
      : null
    if (!this.#page) return
    for (const entry of readdirSync(config.webDir, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || entry.name === 'index.html') continue
      const path = join(entry.parentPath, entry.name)
      const url = `/${relative(config.webDir, path).split(sep).join('/')}`
      // Vite puts a hash of the content in these names, so they never change.
      const cache = url.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache'
      this.#files.set(url, toAsset(extname(entry.name), readFileSync(path), cache))
    }
  }

  get ready(): boolean {
    return this.#page !== null
  }

  serve(c: Ctx, path: string): Response {
    const asset = this.#files.get(path)
    if (asset) return send(c, asset)
    // Every other address belongs to the app in the browser, which shows its own "not found" page.
    if (this.#page && !extname(path)) return send(c, this.#page)
    return c.text(this.#page ? 'Not found' : 'The web pages have not been built. Run: npm run build', 404)
  }
}

function send(c: Ctx, asset: Asset): Response {
  const headers = new Headers({
    'Content-Type': asset.type,
    'Cache-Control': asset.cache,
    ETag: asset.etag,
    Vary: 'Accept-Encoding',
  })
  if (c.req.header('if-none-match')?.replace(/^W\//, '') === asset.etag)
    return new Response(null, { status: 304, headers })
  const accepted = c.req.header('accept-encoding') ?? ''
  const encoding =
    asset.br && /\bbr\b/.test(accepted) ? 'br' : asset.gzip && /\bgzip\b/.test(accepted) ? 'gzip' : null
  const body = (encoding && asset[encoding]) || asset.plain
  if (encoding) headers.set('Content-Encoding', encoding)
  headers.set('Content-Length', String(body.length))
  return new Response(body as Uint8Array<ArrayBuffer>, { headers })
}

function toAsset(extension: string, plain: Buffer, cache: string): Asset {
  const type = TYPES[extension] ?? 'application/octet-stream'
  const asset: Asset = {
    type,
    cache,
    plain,
    etag: `"${createHash('sha256').update(plain).digest('base64url').slice(0, 22)}"`,
  }
  if (/^text\/|svg|manifest/.test(type) && plain.length > 1000) {
    asset.br = brotliCompressSync(plain, { params: { [constants.BROTLI_PARAM_QUALITY]: 9 } })
    asset.gzip = gzipSync(plain, { level: 9 })
  }
  return asset
}

/** Tells the page where it lives and what it is called. A <meta> needs no inline script. */
function withSettings(html: string, config: Config): string {
  const settings = JSON.stringify({
    basePath: config.basePath,
    title: config.title,
    timezone: config.timezone,
  })
  return html
    .replace(
      '<head>',
      `<head>\n    <base href="${escapeHtml(config.basePath)}/">\n    <meta name="app-settings" content="${escapeHtml(settings)}">`,
    )
    .replace(/<title>[^<]*<\/title>/, `<title>${escapeHtml(config.title)}</title>`)
}

const escapeHtml = (text: string) =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
