// Posting gallery media to a WhatsApp chat.
//
// The send runs inside the account's sync run, which is the only thing connected to
// WhatsApp (see sync.ts). Here the file is read out of the media store — cut at a
// keyframe first if a video is too big for WhatsApp — and handed to Baileys, which
// encrypts it, uploads it to WhatsApp's servers and sends the message.
//
// Nothing here throws for a media the user could not have posted: those become a
// failed result with a reason, so one deleted or oversized item doesn't stop the rest.

import type { WASocket } from 'baileys'
import { CHUNK_SIZE, VIDEO_TYPES, type MediaRecord } from '../../../shared/media'
import {
  MAX_OUTBOUND_IMAGE_BYTES,
  MAX_OUTBOUND_VIDEO_BYTES,
  type OutboundMedia,
  type SendRequest,
  type SendResult,
} from '../../../shared/whatsapp'
import { chunkKey, dataStore, getRecord, thumbnailKey } from '../storage'
import { cutBytes, planCut, type RangeReader } from './mp4cut'

/** An upload in progress has no file to send yet. */
const NOT_READY = 'This media is not finished uploading'
/** What a recipient that isn't a WhatsApp account, or a chat the account can't post to, looks like. */
const UNREACHABLE = 403

/** The file that goes to WhatsApp, and whether it had to be cut to fit. */
interface Outbound {
  bytes: Buffer
  mimetype: string
  jpegThumbnail?: string
  cut?: { originalSize: number; originalDuration: number; duration: number }
}

/** A media the user cannot post, with the reason in words they can act on. */
class NotPosted extends Error {}

/** Reads a byte range of a gallery file, out of the 4 MiB chunks it was uploaded in. */
function chunkReader(ownerId: string, id: string, size: number): RangeReader {
  const store = dataStore()
  const indexAt = (byte: number) => Math.floor(byte / CHUNK_SIZE)
  return {
    size,
    async read(start, end) {
      const parts: Buffer[] = []
      for (let i = indexAt(start); i <= indexAt(Math.max(start, end - 1)); i++) {
        const chunk = await store.get(chunkKey(ownerId, id, i), { type: 'arrayBuffer' })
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

/** The thumbnail the browser made at upload time, when it is one WhatsApp accepts. */
async function thumbnailOf(ownerId: string, record: MediaRecord): Promise<string | undefined> {
  if (!record.hasThumbnail) return undefined
  const stored = await dataStore().getWithMetadata(thumbnailKey(ownerId, record.id), { type: 'arrayBuffer' })
  const data = stored?.data as ArrayBuffer | undefined
  return data && stored?.metadata?.type === 'image/jpeg' ? Buffer.from(data).toString('base64') : undefined
}

/**
 * The bytes to post: the file as it is, or — for a video too big for WhatsApp — the part
 * of it before the keyframe where it still fits. Only MP4 and QuickTime files can be cut
 * without re-encoding; anything else over the limit cannot be posted at all.
 */
async function outboundFile(ownerId: string, record: MediaRecord): Promise<Outbound> {
  const jpegThumbnail = await thumbnailOf(ownerId, record)
  const dimensions = record.width && record.height ? { width: record.width, height: record.height } : {}
  if (record.kind === 'image') {
    if (record.size > MAX_OUTBOUND_IMAGE_BYTES) throw new NotPosted('This image is too large for WhatsApp')
    const bytes = await readAll(chunkReader(ownerId, record.id, record.size))
    return { bytes, mimetype: record.type, jpegThumbnail, ...dimensions }
  }
  if (record.size <= MAX_OUTBOUND_VIDEO_BYTES) {
    const bytes = await readAll(chunkReader(ownerId, record.id, record.size))
    return { bytes, mimetype: record.type, jpegThumbnail, ...dimensions }
  }
  const cuttable = (VIDEO_TYPES as readonly string[]).includes(record.type) && record.type !== 'video/webm'
  if (!cuttable) throw new NotPosted(`This video is larger than WhatsApp accepts (${mb(MAX_OUTBOUND_VIDEO_BYTES)})`)
  const plan = await planCut(chunkReader(ownerId, record.id, record.size), MAX_OUTBOUND_VIDEO_BYTES)
  if (!plan) throw new NotPosted(`This video is larger than WhatsApp accepts (${mb(MAX_OUTBOUND_VIDEO_BYTES)}) and could not be cut`)
  const parts: Buffer[] = []
  for await (const piece of cutBytes(plan, chunkReader(ownerId, record.id, record.size))) parts.push(piece)
  return {
    bytes: Buffer.concat(parts),
    mimetype: record.type,
    jpegThumbnail,
    cut: { originalSize: record.size, originalDuration: record.duration ?? plan.originalDuration, duration: plan.duration },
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

async function postOne(
  sock: WASocket,
  userId: string,
  chat: string,
  media: OutboundMedia,
  index: number,
): Promise<SendResult> {
  // An admin posts media of any uploader; a user only their own.
  const ownerId = media.owner || userId
  let name = media.id
  try {
    const record = await getRecord(ownerId, media.id)
    if (!record) throw new NotPosted('This media is no longer in the gallery')
    name = record.name
    if (record.status !== 'ready') throw new NotPosted(NOT_READY)
    if (index > 0) await wait(BETWEEN_ITEMS_MS)
    const { bytes, mimetype, jpegThumbnail, cut, ...dimensions } = await outboundFile(ownerId, record)
    const content =
      record.kind === 'image'
        ? { image: bytes, mimetype, jpegThumbnail, ...dimensions }
        : { video: bytes, mimetype, jpegThumbnail, ...dimensions }
    await sock.sendMessage(chat, content)
    return { name, sent: true, ...(cut ? { cut } : {}) }
  } catch (e) {
    return { name, sent: false, error: e instanceof NotPosted ? e.message : reasonOf(e) }
  }
}

/** The message that goes with the media, sent as its own message before it. */
async function postText(sock: WASocket, chat: string, text: string): Promise<SendResult> {
  try {
    await sock.sendMessage(chat, { text })
    return { name: 'message', sent: true }
  } catch (e) {
    return { name: 'message', sent: false, error: reasonOf(e) }
  }
}

/**
 * Posts every item to the chat and returns what happened. An item that fails doesn't stop
 * the ones after it; the post counts as sent only when all of it got there.
 */
export async function postToChat(sock: WASocket, userId: string, request: SendRequest): Promise<SendRequest> {
  // The message goes first: it says what is coming, and it lands even when an item after
  // it doesn't.
  const textResult = request.text ? await postText(sock, request.chat, request.text) : undefined
  const results: SendResult[] = []
  for (const [index, media] of request.media.entries()) {
    results.push(await postOne(sock, userId, request.chat, media, index))
  }
  const parts = [...results, ...(textResult ? [textResult] : [])]
  const sent = parts.filter((r) => r.sent).length
  const errors = [...new Set(parts.filter((r) => !r.sent).map((r) => r.error).filter(Boolean))]
  return {
    ...request,
    state: sent === parts.length ? 'sent' : 'failed',
    finishedAt: new Date().toISOString(),
    results,
    ...(textResult ? { textResult } : {}),
    ...(errors.length ? { error: errors.join('; ') } : {}),
  }
}