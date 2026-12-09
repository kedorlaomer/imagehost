import type { WhatsAppItem } from '../../../shared/whatsapp'
import { indexStore, shardKey } from './store'

const MONTH = /^\d{4}-\d{2}$/

/**
 * Finds one indexed item of the user in the month it was sent (`?m=YYYY-MM` on the
 * item's URLs), so a thumbnail request reads one index shard rather than all of them.
 */
export async function findItem(userId: string, id: string, req: Request): Promise<WhatsAppItem | null> {
  const month = new URL(req.url).searchParams.get('m')
  if (!month || !MONTH.test(month)) return null
  const items = (await indexStore().get(shardKey(userId, month), { type: 'json' })) as WhatsAppItem[] | null
  return items?.find((item) => item.id === id) ?? null
}
