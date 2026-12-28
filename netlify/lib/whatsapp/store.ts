import { getStore, type Store } from '@netlify/blobs'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import type { SendRequest, WhatsAppChat, WhatsAppItem } from '../../../shared/whatsapp'
import { writeIfUnchanged } from '../storage'

// Everything WhatsApp-related lives in its own stores, keyed by the Identity user id
// first, like the media stores. Admins see none of it.
//
//   whatsapp-state    `${user}`                         LinkState
//   whatsapp-auth     `${user}/creds`                   sealed Baileys credentials
//                     `${user}/keys/${type}/${shard}`   sealed Signal keys, 16 shards per type
//   whatsapp-index    `${user}/items/${YYYY-MM}`        WhatsAppItem[] sent that month (UTC)
//                     `${user}/chats`                   WhatsAppChat[]
//                     `${user}/names`                   Record<jid, display name>
//                     `${user}/name-sources`            Record<jid, where the name comes from>
//                     `${user}/imports/${item}/${media}` empty; the item was copied to gallery media `media`
//                     `${user}/sends/${request}`          SendRequest, a post of media to a chat
//   whatsapp-messages `${user}/${item}`                 StoredMessage, what's needed to download
//   whatsapp-data     `${user}/${item}/chunk/N`, `${user}/${item}/thumbnail`
//
// Only the sync run holding the lease writes the index, messages and data, so those
// need no conditional writes; the browser-facing functions only read them. The few
// things the browser changes (link, unlink, retry) are conditional writes. Each import
// has a key of its own, so imports running side by side never write the same blob.
export const stateStore = () => getStore({ name: 'whatsapp-state', consistency: 'strong' })
export const authStore = () => getStore({ name: 'whatsapp-auth', consistency: 'strong' })
export const indexStore = () => getStore({ name: 'whatsapp-index', consistency: 'strong' })
export const messageStore = () => getStore({ name: 'whatsapp-messages', consistency: 'strong' })
export const waDataStore = () => getStore({ name: 'whatsapp-data' })

export interface LinkState {
  phase: 'unlinked' | 'pairing' | 'linked' | 'logged-out' | 'unlinking'
  /** Pairing by phone number instead of QR code. */
  phoneNumber?: string
  qr?: string
  pairingCode?: string
  me?: { id: string; name?: string }
  linkedAt?: string
  lastSyncAt?: string
  historyProgress?: number
  /** When the phone last sent a history batch. */
  historyAt?: string
  pending?: number
  error?: string
  /** Random id of the run that holds the connection. */
  runId?: string
  /** The holding run renews this; once it has passed, the run is presumed dead. */
  leaseUntil?: string
  /** When a run was last started, so a burst of requests starts only one. */
  triggeredAt?: string
  /** When the browser last looked; a run stays connected a while after that. */
  watchedAt?: string
  /** Items the user asked to download again. */
  retry?: string[]
  /** Videos the browser stored a thumbnail for, to be marked in the index. */
  thumbnails?: string[]
  /** Items waiting for the phone; the hourly run connects while there are any. */
  waiting?: number
  /**
   * Set by hand to ask the phone, once, for statuses older than the oldest one stored
   * (an on-demand history request). The run clears it when it sends the request.
   */
  requestStatusHistory?: boolean
  /**
   * Items indexed before copies of the same media were recognized have been checked
   * for being one, up to this version of the check.
   */
  copiesChecked?: number
  /** The address book was fetched again from a snapshot, up to this version (see sync.ts). */
  contactsSynced?: number
}

export interface StoredMessage {
  /** proto.IWebMessageInfo, serialized with Baileys' BufferJSON. */
  message: string
  attempts: number
  error?: string
  /** The phone uploaded the file again; `message` points at the new copy. */
  reuploaded?: boolean
  /** Base64 key the phone sent with its re-upload; the new copy is encrypted under it. */
  reuploadKey?: string
  /** The user asked for it again, so the phone is asked for the message if that has no key. */
  requested?: boolean
  /** The last request to the phone to send the message again; its answer names it. */
  requestId?: string
  /** When the phone was last asked to re-upload it, while the item waits for an answer. */
  askedAt?: string
}

export const monthOf = (sentAt: string) => sentAt.slice(0, 7)
export const shardKey = (userId: string, month: string) => `${userId}/items/${month}`
export const messageKey = (userId: string, id: string) => `${userId}/${id}`
export const waChunkKey = (userId: string, id: string, index: number) => `${userId}/${id}/chunk/${String(index).padStart(5, '0')}`
export const waThumbnailKey = (userId: string, id: string) => `${userId}/${id}/thumbnail`
export const waDataPrefix = (userId: string, id: string) => `${userId}/${id}/`

const ITEM_ID = /^[0-9a-f]{32}$/
export const isItemId = (value: string | undefined): value is string => !!value && ITEM_ID.test(value)

/** Item id for a WhatsApp message, hashed because message ids are only unique within a chat. */
export async function itemIdFor(chat: string, fromMe: boolean, messageId: string, participant?: string | null): Promise<string> {
  const text = [chat, fromMe ? 1 : 0, messageId, participant ?? ''].join('\n')
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return Array.from(new Uint8Array(digest).subarray(0, 16), (b) => b.toString(16).padStart(2, '0')).join('')
}

/**
 * Item id of message `copiedId`, which a message in `chat` is another copy of. The copy
 * comes from the same sender in the same chat, so its key is the same otherwise. Whether
 * the sender of a group message went into the id depends on how the message arrived
 * (see `addMessage`), so each of `participants` is tried against `known`, in order;
 * without a match, the first is taken. A missing participant stands for none.
 */
export async function copiedItemIdFor(
  chat: string,
  fromMe: boolean,
  copiedId: string,
  participants: (string | null | undefined)[],
  known: (id: string) => boolean,
): Promise<string> {
  const candidates = [...new Set(participants.map((p) => p || undefined))]
  const ids = await Promise.all(candidates.map((p) => itemIdFor(chat, fromMe, copiedId, p)))
  return ids.find(known) ?? ids[0]
}

export async function getState(userId: string): Promise<{ state: LinkState; etag?: string }> {
  const result = await stateStore().getWithMetadata(userId, { type: 'json' })
  return result?.etag ? { state: result.data as LinkState, etag: result.etag } : { state: { phase: 'unlinked' } }
}

const UPDATE_ATTEMPTS = 10

/**
 * Reads the state, applies `change` and writes the result unless the state changed in
 * between, retrying on conflict. `change` returns null to leave the state alone.
 */
export async function updateState(userId: string, change: (state: LinkState) => LinkState | null): Promise<LinkState> {
  const store = stateStore()
  for (let attempt = 0; attempt < UPDATE_ATTEMPTS; attempt++) {
    const { state, etag } = await getState(userId)
    const next = change(state)
    if (!next) return state
    const modified = etag
      ? await writeIfUnchanged(store, userId, next, etag)
      : (await store.setJSON(userId, next, { onlyIfNew: true })).modified
    if (modified) return next
    await new Promise((r) => setTimeout(r, 30 * (attempt + 1)))
  }
  throw new Error('The WhatsApp link is being changed elsewhere. Please try again.')
}

// Session secrets are sealed with a key from the environment, so the blob store alone
// is not enough to take over an account. AES-256-GCM with a fresh IV per value, bound
// to the blob key so a value can't be moved to another user or slot.
export function sessionKey(): Buffer {
  const hex = process.env.WHATSAPP_SESSION_KEY ?? ''
  if (!/^[0-9a-f]{64}$/i.test(hex)) throw new Error('WHATSAPP_SESSION_KEY must be 64 hex digits')
  return Buffer.from(hex, 'hex')
}

export function seal(plaintext: string, context: string): ArrayBuffer {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', sessionKey(), iv)
  cipher.setAAD(Buffer.from(context))
  const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  const sealed = Buffer.concat([iv, cipher.getAuthTag(), body])
  return sealed.buffer.slice(sealed.byteOffset, sealed.byteOffset + sealed.length) as ArrayBuffer
}

export function unseal(sealed: ArrayBuffer, context: string): string {
  const bytes = Buffer.from(sealed)
  const decipher = createDecipheriv('aes-256-gcm', sessionKey(), bytes.subarray(0, 12))
  decipher.setAAD(Buffer.from(context))
  decipher.setAuthTag(bytes.subarray(12, 28))
  return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8')
}

const CONCURRENCY = 16

/** Runs `fn` over `items`, at most CONCURRENCY at a time. */
export async function eachLimited<T>(items: T[], fn: (item: T) => Promise<unknown>): Promise<void> {
  for (let i = 0; i < items.length; i += CONCURRENCY) await Promise.all(items.slice(i, i + CONCURRENCY).map(fn))
}

/**
 * Writes all of `items` at once. Those that fail are passed to `keep`, to be written another
 * time; only when every write is over does the first failure throw.
 */
export async function writeAll<T>(items: T[], write: (item: T) => Promise<unknown>, keep: (item: T) => void): Promise<void> {
  const results = await Promise.allSettled(items.map(write))
  results.forEach((result, i) => result.status === 'rejected' && keep(items[i]))
  const failure = results.find((result) => result.status === 'rejected')
  if (failure) throw failure.reason
}

/** Deletes every blob under `prefix` in `store`. */
export async function deletePrefix(store: Store, prefix: string): Promise<void> {
  for await (const page of store.list({ prefix, paginate: true })) {
    await eachLimited(page.blobs, (b) => store.delete(b.key))
  }
}

/** Deletes the user's WhatsApp credentials and Signal keys. */
export async function deleteSession(userId: string): Promise<void> {
  await deletePrefix(authStore(), `${userId}/`)
}

/** Every indexed item of a user, newest first. Reads the month shards in parallel. */
export async function readIndex(userId: string): Promise<WhatsAppItem[]> {
  const store = indexStore()
  const { blobs } = await store.list({ prefix: `${userId}/items/` })
  const shards: WhatsAppItem[][] = []
  await eachLimited(blobs, async (b) => {
    shards.push(((await store.get(b.key, { type: 'json' })) as WhatsAppItem[] | null) ?? [])
  })
  return shards.flat().sort((a, b) => b.sentAt.localeCompare(a.sentAt))
}

export async function readIndexed<T>(userId: string, name: 'chats' | 'names' | 'name-sources', fallback: T): Promise<T> {
  return ((await indexStore().get(`${userId}/${name}`, { type: 'json' })) as T | null) ?? fallback
}

export type Chats = WhatsAppChat[]

const sendsPrefix = (userId: string) => `${userId}/sends/`
export const sendKey = (userId: string, requestId: string) => `${sendsPrefix(userId)}${requestId}`

/** One send request, or null if it is not there (never posted, or long since cleaned up). */
export async function readSend(userId: string, requestId: string): Promise<SendRequest | null> {
  return (await indexStore().get(sendKey(userId, requestId), { type: 'json' })) as SendRequest | null
}

/**
 * The user's send requests, oldest first. Requests whose state is not `queued` and that
 * are older than `maxAgeMs` are deleted, so a finished or abandoned post does not pile up.
 */
export async function listSends(userId: string, maxAgeMs: number): Promise<SendRequest[]> {
  const prefix = sendsPrefix(userId)
  const cutoff = Date.now() - maxAgeMs
  const requests: SendRequest[] = []
  for await (const page of indexStore().list({ prefix, paginate: true })) {
    for (const { key } of page.blobs) {
      const request = (await indexStore().get(key, { type: 'json' })) as SendRequest | null
      if (!request) continue
      const age = Date.parse(request.createdAt)
      if (Number.isFinite(age) && age < cutoff && request.state !== 'queued') {
        await indexStore().delete(key)
        continue
      }
      requests.push(request)
    }
  }
  return requests.sort((a, b) => a.createdAt.localeCompare(b.createdAt))
}

export const putSend = (userId: string, request: SendRequest) => indexStore().setJSON(sendKey(userId, request.id), request)

/** A fresh id for a send request. */
export const newSendId = () => randomBytes(8).toString('hex')

const importsPrefix = (userId: string, item = '') => `${userId}/imports/${item && `${item}/`}`
export const importKey = (userId: string, item: string, mediaId: string) => `${importsPrefix(userId, item)}${mediaId}`

/** The gallery copies made of the user's items, or of one item, as [item id, media id] pairs. */
export async function readImports(userId: string, item?: string): Promise<[string, string][]> {
  const prefix = importsPrefix(userId, item)
  const pairs: [string, string][] = []
  for await (const page of indexStore().list({ prefix, paginate: true })) {
    for (const { key } of page.blobs) {
      const [itemId, mediaId] = key.slice(importsPrefix(userId).length).split('/')
      if (itemId && mediaId) pairs.push([itemId, mediaId])
    }
  }
  return pairs
}

/**
 * Deletes everything stored for a user's link: session, index, messages and media.
 * The state goes last, so a delete that fails halfway still shows as unlinking and is
 * finished by the next run.
 */
export async function deleteEverything(userId: string): Promise<void> {
  await deletePrefix(authStore(), `${userId}/`)
  await deletePrefix(indexStore(), `${userId}/`)
  await deletePrefix(messageStore(), `${userId}/`)
  await deletePrefix(waDataStore(), `${userId}/`)
  await stateStore().delete(userId)
}
