// Posting gallery media and WhatsApp items to a WhatsApp chat.
//
// The send runs inside the account's sync run, which is the only thing connected to
// WhatsApp (see sync.ts). Here the file is read out of the store it is in — cut at a
// keyframe first if a video is too big for WhatsApp — and handed to Baileys, which
// encrypts it, uploads it to WhatsApp's servers and sends the message.
//
// Nothing here throws for a media the user could not have posted: those become a
// failed result with a reason, so one deleted or oversized item doesn't stop the rest.

import type { Store } from '@netlify/blobs'
import type { AnyMessageContent, WASocket } from 'baileys'
import { CHUNK_SIZE, VIDEO_TYPES } from '../../../shared/media'
import {
  MAX_OUTBOUND_AUDIO_BYTES,
  MAX_OUTBOUND_IMAGE_BYTES,
  MAX_OUTBOUND_VIDEO_BYTES,
  type OutboundMedia,
  type SendRequest,
  type SendResult,
  type WhatsAppKind,
} from '../../../shared/whatsapp'
import { chunkKey, dataStore, getRecord, thumbnailKey } from '../storage'
import { findItemIn } from './items'
import { cutBytes, planCut, type RangeReader } from './mp4cut'
import { waChunkKey, waDataStore, waThumbnailKey } from './store'

/** An upload in progress has no file to send yet. */
const NOT_READY = 'This media is not finished uploading'
/** What a recipient that isn't a WhatsApp account, or a chat the account can't post to, looks like. */
const UNREACHABLE = 403

/** A stored file to post, from the gallery or the WhatsApp tab. */
interface Source {
  name: string
  kind: WhatsAppKind
  type: string
  size: number
  width?: number
  height?: number
  duration?: number
  /** Voice note rather than an audio file. */
  voice?: boolean
  store: Store
  chunkKey: (index: number) => string
  /** Absent if there is no thumbnail. */
  thumbnailKey?: string
}

/** The file that goes to WhatsApp, and whether it had to be cut to fit. */
interface Outbound {
  bytes: Buffer
  mimetype: string
  jpegThumbnail?: string
  width?: number
  height?: number
  cut?: { originalSize: number; originalDuration: number; duration: number }
}

/** A media the user cannot post, with the reason in words they can act on. */
class NotPosted extends Error {
  constructor(
    message: string,
    /** What the media is called, where that is known before there is a file. */
    readonly media?: string,
  ) {
    super(message)
  }
}

/** Finds gallery media, or an item of the user's WhatsApp tab. */
async function sourceOf(userId: string, { owner, id, month }: OutboundMedia): Promise<Source> {
  if (month) {
    const item = await findItemIn(userId, id, month)
    if (item?.state !== 'ready') throw new NotPosted('This media is no longer on the WhatsApp tab')
    const { kind, type, size, width, height, duration, voice } = item
    return {
      name: `WhatsApp ${item.sentAt.slice(0, 19).replace('T', ' ')}`,
      ...{ kind, type, size, width, height, duration, voice },
      store: waDataStore(),
      chunkKey: (index) => waChunkKey(userId, id, index),
      thumbnailKey: item.hasThumbnail ? waThumbnailKey(userId, id) : undefined,
    }
  }
  // An admin posts media of any uploader; a user only their own.
  const ownerId = owner || userId
  const record = await getRecord(ownerId, id)
  if (!record) throw new NotPosted('This media is no longer in the gallery')
  if (record.status !== 'ready') throw new NotPosted(NOT_READY, record.name)
  const { name, kind, type, size, width, height, duration } = record
  return {
    ...{ name, kind, type, size, width, height, duration },
    store: dataStore(),
    chunkKey: (index) => chunkKey(ownerId, id, index),
    thumbnailKey: record.hasThumbnail ? thumbnailKey(ownerId, id) : undefined,
  }
}

/** Reads a byte range of a stored file, out of its 4 MiB chunks. */
function chunkReader({ store, chunkKey, size }: Source): RangeReader {
  const indexAt = (byte: number) => Math.floor(byte / CHUNK_SIZE)
  return {
    size,
    async read(start, end) {
      const parts: Buffer[] = []
      for (let i = indexAt(start); i <= indexAt(Math.max(start, end - 1)); i++) {
        const chunk = await store.get(chunkKey(i), { type: 'arrayBuffer' })
        if (!chunk) throw new NotPosted('The file is missing a part and cannot be sent')
        const buffer = Buffer.from(chunk as ArrayBuffer)
        parts.push(buffer.subarray(Math.max(0, start - i * CHUNK_SIZE), Math.min(buffer.length, end - i * CHUNK_SIZE)))
      }
      const bytes = Buffer.concat(parts)
      if (bytes.length !== end - start) throw new NotPosted('The file is incomplete and cannot be sent')
      return bytes
    },
  }
}

/** The whole file, read one chunk at a time. */
async function readAll(reader: RangeReader): Promise<Buffer> {
  const parts: Buffer[] = []
  for (let pos = 0; pos < reader.size; pos += 16 * 1024 * 1024) {
    parts.push(await reader.read(pos, Math.min(reader.size, pos + 16 * 1024 * 1024)))
  }
  return Buffer.concat(parts)
}

/** The thumbnail stored with the file, when it is one WhatsApp accepts. */
async function thumbnailOf({ store, thumbnailKey }: Source): Promise<string | undefined> {
  if (!thumbnailKey) return undefined
  const stored = await store.getWithMetadata(thumbnailKey, { type: 'arrayBuffer' })
  const data = stored?.data as ArrayBuffer | undefined
  return data && stored?.metadata?.type === 'image/jpeg' ? Buffer.from(data).toString('base64') : undefined
}

/**
 * The bytes to post: the file as it is, or — for a video too big for WhatsApp — the part
 * of it before the keyframe where it still fits. Only MP4 and QuickTime files can be cut
 * without re-encoding; anything else over the limit cannot be posted at all.
 */
async function outboundFile(source: Source): Promise<Outbound> {
  const reader = chunkReader(source)
  if (source.kind === 'audio') {
    if (source.size > MAX_OUTBOUND_AUDIO_BYTES) throw new NotPosted(`This audio is too large to send (over ${mb(MAX_OUTBOUND_AUDIO_BYTES)})`)
    return { bytes: await readAll(reader), mimetype: source.type }
  }
  const jpegThumbnail = await thumbnailOf(source)
  const dimensions = source.width && source.height ? { width: source.width, height: source.height } : {}
  if (source.kind === 'image') {
    if (source.size > MAX_OUTBOUND_IMAGE_BYTES) throw new NotPosted('This image is too large for WhatsApp')
    const bytes = await readAll(reader)
    return { bytes, mimetype: source.type, jpegThumbnail, ...dimensions }
  }
  if (source.size <= MAX_OUTBOUND_VIDEO_BYTES) {
    const bytes = await readAll(reader)
    return { bytes, mimetype: source.type, jpegThumbnail, ...dimensions }
  }
  const cuttable = (VIDEO_TYPES as readonly string[]).includes(source.type) && source.type !== 'video/webm'
  if (!cuttable) throw new NotPosted(`This video is larger than WhatsApp accepts (${mb(MAX_OUTBOUND_VIDEO_BYTES)})`)
  const plan = await planCut(reader, MAX_OUTBOUND_VIDEO_BYTES)
  if (!plan) throw new NotPosted(`This video is larger than WhatsApp accepts (${mb(MAX_OUTBOUND_VIDEO_BYTES)}) and could not be cut`)
  const parts: Buffer[] = []
  for await (const piece of cutBytes(plan, reader)) parts.push(piece)
  return {
    bytes: Buffer.concat(parts),
    mimetype: source.type,
    jpegThumbnail,
    cut: { originalSize: source.size, originalDuration: source.duration ?? plan.originalDuration, duration: plan.duration },
  }
}

const mb = (bytes: number) => `${Math.round(bytes / (1024 * 1024))} MB`

/** Turns whatever Baileys threw into something worth showing the user. */
function reasonOf(e: unknown): string {
  const status = (e as { output?: { statusCode?: number } })?.output?.statusCode
  if (status === UNREACHABLE) return 'This chat is not reachable on WhatsApp'
  if (status === 401 || status === 406 || status === 419) return 'The WhatsApp link is no longer valid; link again and try again'
  const message = (e as Error)?.message
  return message && message.length < 120 ? message : 'WhatsApp refused the message'
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** Items go one after another with a short pause, so a burst doesn't look like spam. */
const BETWEEN_ITEMS_MS = 500

/** The message as Baileys takes it. Audio has no caption on WhatsApp, so it leaves it to the next item. */
function contentOf(source: Source, { bytes, mimetype, ...preview }: Omit<Outbound, 'cut'>, caption?: string): AnyMessageContent {
  if (source.kind === 'image') return { image: bytes, mimetype, caption, ...preview }
  if (source.kind === 'video') return { video: bytes, mimetype, caption, ...preview }
  // The index keeps the type without its codec, which phones want to see on a voice note.
  const voice = source.voice && mimetype === 'audio/ogg'
  return { audio: bytes, mimetype: voice ? 'audio/ogg; codecs=opus' : mimetype, ptt: !!source.voice, seconds: source.duration }
}

async function postOne(
  sock: WASocket,
  userId: string,
  chat: string,
  media: OutboundMedia,
  index: number,
  caption?: string,
): Promise<{ result: SendResult; captioned?: boolean }> {
  let name = media.id
  try {
    const source = await sourceOf(userId, media)
    name = source.name
    if (index > 0) await wait(BETWEEN_ITEMS_MS)
    const { cut, ...file } = await outboundFile(source)
    await sock.sendMessage(chat, contentOf(source, file, caption))
    return { result: { name, sent: true, ...(cut ? { cut } : {}) }, captioned: source.kind !== 'audio' }
  } catch (e) {
    if (e instanceof NotPosted && e.media) name = e.media
    return { result: { name, sent: false, error: e instanceof NotPosted ? e.message : reasonOf(e) } }
  }
}

/**
 * Posts every item to the chat and returns what happened. An item that fails doesn't stop
 * the ones after it; the post counts as sent only when all of it got there.
 */
export async function postToChat(sock: WASocket, userId: string, request: SendRequest): Promise<SendRequest> {
  // The message is the caption of the first item that arrives and can have one, so it
  // isn't lost with an item that doesn't.
  let caption = request.text
  const results: SendResult[] = []
  for (const [index, media] of request.media.entries()) {
    const { result, captioned } = await postOne(sock, userId, request.chat, media, index, caption)
    if (captioned) caption = undefined
    results.push(result)
  }
  const sent = results.filter((r) => r.sent).length
  const errors = [...new Set(results.filter((r) => !r.sent).map((r) => r.error).filter(Boolean))]
  return {
    ...request,
    state: sent === results.length ? 'sent' : 'failed',
    finishedAt: new Date().toISOString(),
    results,
    ...(errors.length ? { error: errors.join('; ') } : {}),
  }
}