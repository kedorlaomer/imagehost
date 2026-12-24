import type { Config } from '@netlify/functions'
import { MAX_OUTBOUND_TEXT, type OutboundMedia, type SendRequest } from '../../shared/whatsapp'
import { checkOrigin, error, isAdmin, json, readJson, requireUser } from '../lib/http'
import { isMediaId, isOwnerId } from '../lib/storage'
import { isMonth } from '../lib/whatsapp/items'
import { getState, isItemId, newSendId, putSend } from '../lib/whatsapp/store'
import { ensureRun } from '../lib/whatsapp/trigger'

/** More than this at once is more than anyone means to post in one go. */
const MAX_ITEMS = 50

const JID = /^[^@\s]{1,64}@(s\.whatsapp\.net|g\.us|lid)$/
const NUMBER = /^\d{7,15}$/

/**
 * The chat a post goes to, as a JID. The recipient picker offers the user's chats, whose
 * JIDs are taken as they are; a number typed in becomes the contact's JID, which WhatsApp
 * answers for whether that number has an account.
 */
function recipientOf(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const chat = value.trim()
  if (JID.test(chat)) return chat
  const digits = chat.replace(/[\s()+-]/g, '')
  return NUMBER.test(digits) ? `${digits}@s.whatsapp.net` : null
}

// Posts gallery media or WhatsApp items to one chat. Nothing is sent here: the request is queued and the
// account's sync run, which is what holds the WhatsApp connection, sends it (see
// lib/whatsapp/outbound.ts). The browser watches it at /api/whatsapp/send/:id.
export default async (req: Request) => {
  const forbidden = checkOrigin(req)
  if (forbidden) return forbidden
  const user = await requireUser()
  if (user instanceof Response) return user

  const body = await readJson<{ chat?: unknown; media?: unknown; text?: unknown }>(req)
  if (body instanceof Response) return body
  const chat = recipientOf(body.chat)
  if (!chat) return error(400, 'Choose a chat or type a number')

  // A message is optional; what is typed goes as it is, and only its length is judged.
  const typed = typeof body.text === 'string' ? body.text.trim() : ''
  if (typed.length > MAX_OUTBOUND_TEXT) return error(400, `A message is at most ${MAX_OUTBOUND_TEXT} characters`)

  if (!Array.isArray(body.media) || body.media.length === 0) return error(400, 'Choose at least one item')
  if (body.media.length > MAX_ITEMS) return error(400, `At most ${MAX_ITEMS} items at a time`)
  const media: OutboundMedia[] = []
  for (const entry of body.media) {
    const { owner, id, month } = (entry ?? {}) as { owner?: unknown; id?: unknown; month?: unknown }
    // A WhatsApp item names no owner: it is only ever looked up among the sender's own.
    if (month !== undefined) {
      if (!isMonth(month) || !isItemId(id as string) || owner !== undefined) return error(400, 'Unknown media')
      media.push({ id: id as string, month })
      continue
    }
    const uploader = typeof owner === 'string' ? owner : undefined
    if (!isMediaId(id as string) || (uploader !== undefined && !isOwnerId(uploader))) {
      return error(400, 'Unknown media')
    }
    // Media of somebody else belongs to an admin's All media tab; a user has none to post.
    if ((uploader ?? user.id) !== user.id && !isAdmin(user)) return error(403, 'You may only post your own media')
    media.push({ id: id as string, ...(uploader ? { owner: uploader } : {}) })
  }

  const { state } = await getState(user.id)
  if (state.phase !== 'linked') {
    return error(409, state.phase === 'logged-out' ? 'Your WhatsApp link was removed on the phone; link again to post' : 'Link your WhatsApp account first')
  }

  const request: SendRequest = {
    id: newSendId(),
    chat,
    media,
    ...(typed ? { text: typed } : {}),
    createdAt: new Date().toISOString(),
    state: 'queued',
  }
  await putSend(user.id, request)
  // Started here so a post doesn't wait for the first poll; the poll starts one too if
  // this didn't take.
  await ensureRun(user.id, new URL(req.url).origin).catch((e) => console.error('whatsapp-send: could not start a run', e))
  return json(request, 202)
}

export const config: Config = {
  path: '/api/whatsapp/send',
  method: 'POST',
}