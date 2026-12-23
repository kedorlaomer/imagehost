import type { Config } from '@netlify/functions'
import type { WhatsAppChat } from '../../shared/whatsapp'
import { json, requireUser } from '../lib/http'
import { getState, readIndexed } from '../lib/whatsapp/store'

// The chats a post could go to, for the recipient picker on the My media and All media
// tabs. Cheaper than the WhatsApp tab's listing: no items are read, and no connection is
// asked for, so opening the gallery never starts a sync run.
export default async () => {
  const user = await requireUser()
  if (user instanceof Response) return user
  const [{ state }, chats, names] = await Promise.all([
    getState(user.id),
    readIndexed<WhatsAppChat[]>(user.id, 'chats', []),
    readIndexed<Record<string, string>>(user.id, 'names', {}),
  ])
  // Anything but a working link cannot post anything, and says so rather than offering chats.
  if (state.phase !== 'linked') return json({ linked: false, phase: state.phase, chats: [], names: {} })
  return json({
    linked: true,
    phase: state.phase,
    chats: chats.map((chat) => ({ ...chat, name: names[chat.jid] ?? '' })),
    names: Object.fromEntries(chats.map((chat) => [chat.jid, names[chat.jid] ?? ''])),
  })
}

export const config: Config = {
  path: '/api/whatsapp/chats',
  method: 'GET',
}