import { basename } from 'node:path'
import { kindOf, readManifest } from '../data/find-files.ts'
import { requireOffsite } from '../jobs/copy.ts'
import type { Services } from '../services.ts'

/**
 * Adds the backups in the bucket that this app does not know. After a server
 * was lost, a new installation finds its backups this way.
 */
export async function findOffsiteBackups(services: Services): Promise<number> {
  const { backups, databases } = services
  const storage = requireOffsite(services)
  const keys = new Set(await storage.list())
  const known = backups.knownOffsiteKeys()
  let found = 0
  for (const key of keys) {
    const kind = kindOf(basename(key))
    if (!kind || known.has(key) || !keys.has(`${key}.json`)) continue
    const about = readManifest(await storage.getText(`${key}.json`))
    if (!about || backups.find(about.id)) continue
    const path = key.split('/').slice(-2).join('/')
    if (backups.isPathTaken(path)) continue
    const { host, port, dbname, name } = about.database
    const database = databases
      .list()
      .find((db) => db.host === host && db.port === port && db.dbname === dbname)
    backups.insert({
      id: about.id,
      database_id: database?.id ?? null,
      database_name: database?.name ?? name,
      schedule_id: null,
      schedule_name: about.schedule,
      run_id: null,
      origin: 'found',
      path,
      local: 0,
      format: kind.format,
      compression: about.compression,
      encrypted: kind.encrypted,
      size_bytes: about.sizeBytes,
      sha256: about.sha256,
      server_version: about.serverVersion,
      tool_version: about.toolVersion,
      encoding: about.encoding,
      contents: about.contents ? JSON.stringify(about.contents) : null,
      pinned: 0,
      note: null,
      verification: 'unverified',
      verification_detail: null,
      verified_at: null,
      offsite_key: key,
      offsite_at: Date.now(),
      created_at: Date.parse(about.createdAt),
    })
    found++
  }
  return found
}
