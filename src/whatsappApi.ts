import type { OutboundMedia, SendRequest, WhatsAppChat } from '../shared/whatsapp'

async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(path, {
    credentials: 'same-origin',
    ...init,
    headers: init.body ? { 'content-type': 'application/json', ...init.headers } : init.headers,
  })
  if (!res.ok) {
    const body = await res.json().catch(() => ({}))
    throw new Error(body.error ?? `${init.method ?? 'GET'} ${path} failed (${res.status})`)
  }
  return res.json()
}

/**
 * The chats a post could go to. A `null` return means the account isn't linked, so the
 * gallery offers no post at all; the chats come without their items, and without asking
 * for a connection, so opening the gallery never starts a sync run.
 */
export async function loadChats(): Promise<WhatsAppChat[] | null> {
  const { linked, chats } = await api<{ linked: boolean; chats: WhatsAppChat[] }>('/api/whatsapp/chats')
  return linked ? chats : null
}

/** Queues a post of gallery media or WhatsApp items to one chat. Nothing has gone out yet: the account's
 * WhatsApp connection sends it, in the sync run that holds it. */
export function postMedia(chat: string, media: OutboundMedia[], text?: string): Promise<SendRequest> {
  return api<SendRequest>('/api/whatsapp/send', {
    method: 'POST',
    body: JSON.stringify({ chat, media, ...(text ? { text } : {}) }),
  })
}

/** What became of one post. The browser asks again until it is `sent` or `failed`. */
export const postStatus = (id: string) => api<SendRequest>(`/api/whatsapp/send/${encodeURIComponent(id)}`)