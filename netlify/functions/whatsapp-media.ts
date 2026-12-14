import type { Config } from '@netlify/functions'
import { STATUS_LIFETIME_MS, type WhatsAppItem, type WhatsAppPage } from '../../shared/whatsapp'
import { error, json, requireUser } from '../lib/http'
import { existingMediaIds } from '../lib/labels'
import { visibleItems } from '../lib/whatsapp/items'
import { readImports, readIndex, readIndexed, type Chats } from '../lib/whatsapp/store'

const PAGE_SIZE = 120

// Lists WhatsApp media, newest first, `PAGE_SIZE` at a time.
//   ?view=statuses           contacts' statuses from the last 24 hours
//   ?view=chats[&chat=JID]   chat media, optionally of one chat
//   &kind=image|video|audio  only that kind
//   &offset=N                next page
export default async (req: Request) => {
  const user = await requireUser()
  if (user instanceof Response) return user
  const params = new URL(req.url).searchParams
  const view = params.get('view') ?? 'chats'
  if (view !== 'chats' && view !== 'statuses') return error(400, 'Unknown view')
  const chat = params.get('chat')
  const kind = params.get('kind')
  const offset = Math.max(0, Number(params.get('offset')) || 0)

  const [all, names, copies, existing] = await Promise.all([
    readIndex(user.id),
    readIndexed<Record<string, string>>(user.id, 'names', {}),
    readImports(user.id),
    existingMediaIds(user.id),
  ])
  // A copy the user has since deleted from My media no longer counts. One made of a copy
  // of the same media that was superseded by a better one counts for the better one.
  const imports: Record<string, string> = Object.fromEntries(copies.filter(([, mediaId]) => existing.has(mediaId)))
  for (const item of all) {
    if (item.supersededBy && imports[item.id]) imports[item.supersededBy] ??= imports[item.id]
  }
  const statusCutoff = new Date(Date.now() - STATUS_LIFETIME_MS).toISOString()
  const matches = (item: WhatsAppItem) =>
    (view === 'statuses' ? item.isStatus && item.sentAt > statusCutoff : !item.isStatus) &&
    (!chat || item.chat === chat) &&
    (!kind || item.kind === kind)
  // One item per picture or video, though WhatsApp may have sent several copies.
  const filtered = visibleItems(all).filter(matches)
  const items = filtered.slice(offset, offset + PAGE_SIZE).map((item) => ({ ...item, importedAs: imports[item.id] }))

  const pageNames: Record<string, string> = {}
  for (const item of items) {
    for (const jid of [item.chat, item.sender]) if (jid && names[jid]) pageNames[jid] = names[jid]
  }
  const page: WhatsAppPage = { items, names: pageNames, total: filtered.length }
  if (view === 'chats' && offset === 0) {
    const chats = await readIndexed<Chats>(user.id, 'chats', [])
    page.chats = chats.map((c) => ({ ...c, name: names[c.jid] ?? '' }))
  }
  return json(page)
}

export const config: Config = {
  path: '/api/whatsapp/media',
  method: 'GET',
}
