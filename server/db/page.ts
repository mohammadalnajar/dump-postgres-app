import type { Page } from '../../shared/types.ts'

/**
 * Long lists are read page by page, newest first. The cursor names the last row
 * of a page by its time and its id, so that rows of the same moment are neither
 * skipped nor shown twice.
 */
export function parseCursor(text: string | undefined): [at: number, id: string] {
  const [at = '', id = ''] = (text ?? '').split('~')
  return /^\d{1,15}$/.test(at) ? [Number(at), id] : [Number.MAX_SAFE_INTEGER, '']
}

/** `rows` holds one more than the limit when there is a next page. */
export function toPage<Row extends { id: string; created_at: number }, Item>(
  rows: Row[],
  limit: number,
  toItem: (row: Row) => Item,
): Page<Item> {
  const page = rows.slice(0, limit)
  const last = rows.length > limit ? page.at(-1) : undefined
  return { items: page.map(toItem), next: last ? `${last.created_at}~${last.id}` : null }
}
