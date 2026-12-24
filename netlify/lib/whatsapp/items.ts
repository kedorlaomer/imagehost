import { copyGroupOf, shownCopy, type WhatsAppItem } from '../../../shared/whatsapp'
import { indexStore, shardKey } from './store'

const MONTH = /^\d{4}-\d{2}$/
export const isMonth = (value: unknown): value is string => typeof value === 'string' && MONTH.test(value)

/** Finds the item a request is about, by the month on the item's URLs (`?m=YYYY-MM`). */
export async function findItem(userId: string, id: string, req: Request): Promise<WhatsAppItem | null> {
  const month = new URL(req.url).searchParams.get('m')
  return isMonth(month) ? findItemIn(userId, id, month) : null
}

/**
 * Finds one indexed item of the user in the month it was sent, so a thumbnail request
 * reads one index shard rather than all of them. A copy superseded by a better one is
 * gone, like its file.
 */
export async function findItemIn(userId: string, id: string, month: string): Promise<WhatsAppItem | null> {
  const items = (await indexStore().get(shardKey(userId, month), { type: 'json' })) as WhatsAppItem[] | null
  const item = items?.find((item) => item.id === id)
  return item && !item.supersededBy ? item : null
}

/**
 * What the user sees of the items: one per picture or video. Superseded copies are
 * left out, and of copies not yet decided between, the one to show. Keeps the order.
 */
export function visibleItems(items: WhatsAppItem[]): WhatsAppItem[] {
  const groups = new Map<string, WhatsAppItem[]>()
  for (const item of items) {
    if (item.supersededBy) continue
    const group = groups.get(copyGroupOf(item))
    if (group) group.push(item)
    else groups.set(copyGroupOf(item), [item])
  }
  const shown = new Set([...groups.values()].map((copies) => (copies.length === 1 ? copies[0] : shownCopy(copies))))
  return items.filter((item) => shown.has(item))
}
