import {
  DEFAULT_ORIGIN,
  downloadContentFromMessage,
  downloadEncryptedContent,
  getHttpStream,
  getMediaKeys,
  getUrlFromDirectPath,
  isWhatsAppMediaHost,
  normalizeMessageContent,
  proto,
  type BaileysEventEmitter,
  type BaileysEventMap,
  type WAMessage,
} from 'baileys'
import { Jimp } from 'jimp'
import { createHash } from 'node:crypto'
import { CHUNK_SIZE, MAX_THUMBNAIL_BYTES } from '../../../shared/media'
import { MAX_WHATSAPP_BYTES, type WhatsAppFailure, type WhatsAppKind } from '../../../shared/whatsapp'
import { cutBytes, planCut, type RangeReader } from './mp4cut'
import { waChunkKey, waDataStore, waThumbnailKey } from './store'

type MediaContent = proto.Message.IImageMessage | proto.Message.IVideoMessage | proto.Message.IAudioMessage

export interface MediaInfo {
  kind: WhatsAppKind
  /** Key for Baileys' media decryption. */
  mediaType: 'image' | 'video' | 'audio' | 'ptv'
  content: MediaContent
  voice: boolean
}

/** The image, video or audio of a message, looking inside view-once and disappearing wrappers. */
export function mediaOf(message: proto.IMessage | null | undefined): MediaInfo | null {
  const m = normalizeMessageContent(message)
  if (!m) return null
  if (m.imageMessage) return { kind: 'image', mediaType: 'image', content: m.imageMessage, voice: false }
  if (m.videoMessage) return { kind: 'video', mediaType: 'video', content: m.videoMessage, voice: false }
  if (m.ptvMessage) return { kind: 'video', mediaType: 'ptv', content: m.ptvMessage, voice: false }
  if (m.audioMessage) return { kind: 'audio', mediaType: 'audio', content: m.audioMessage, voice: !!m.audioMessage.ptt }
  return null
}

/** Whether a message is view-once media. The media doesn't always say so itself; the wrapper around it may be all there is. */
export function isViewOnce(message: proto.IMessage | null | undefined): boolean {
  const wrapped = [message, message?.ephemeralMessage?.message].some((m) => m?.viewOnceMessage || m?.viewOnceMessageV2 || m?.viewOnceMessageV2Extension)
  return wrapped || !!mediaOf(message)?.content.viewOnce
}

/**
 * Keeps caption edits from replacing the media they are about. Baileys collects events for
 * a moment, and merges an edit into a message still held there by overwriting its content;
 * an edit has the new caption but no media key, so the media could never be downloaded.
 * Such edits are taken out before Baileys sees them, and their captions given to `onCaption`.
 */
export function keepEditedMedia(ev: Pick<BaileysEventEmitter, 'emit'>, onCaption: (messageId: string, caption: string) => void): void {
  const emit = ev.emit.bind(ev)
  ev.emit = (event, value) => {
    if (event !== 'messages.update') return emit(event, value)
    const updates = (value as BaileysEventMap['messages.update']).map(({ key, update }) => {
      const edited = update.message?.editedMessage ? mediaOf(update.message) : null
      if (!edited || edited.content.mediaKey) return { key, update }
      const { caption } = edited.content as proto.Message.IImageMessage
      if (key.id) onCaption(key.id, caption ?? '')
      // The time is that of the edit, and would replace the message's as well.
      const { message: _, messageTimestamp: __, ...rest } = update
      return { key, update: rest }
    })
    return emit('messages.update', updates)
  }
}

const { AssociationType } = proto.MessageAssociation
/** Associations that make a message another copy of its parent's media rather than media of its own. */
const COPY_ASSOCIATIONS = new Set<number>([
  AssociationType.HD_IMAGE_DUAL_UPLOAD,
  AssociationType.HD_VIDEO_DUAL_UPLOAD,
  AssociationType.HEVC_VIDEO_DUAL_UPLOAD,
  AssociationType.AV1_VIDEO_DUAL_UPLOAD,
  AssociationType.STREAMED_HD_VIDEO_DUAL_UPLOAD,
  AssociationType.STREAMED_HEVC_VIDEO_DUAL_UPLOAD,
  AssociationType.ORIGINAL_IMAGE_DUAL_UPLOAD,
  AssociationType.ORIGINAL_VIDEO_DUAL_UPLOAD,
  AssociationType.MOTION_PHOTO,
])

const VIDEO_CODECS: Partial<Record<number, 'hevc' | 'av1'>> = {
  [AssociationType.HEVC_VIDEO_DUAL_UPLOAD]: 'hevc',
  [AssociationType.STREAMED_HEVC_VIDEO_DUAL_UPLOAD]: 'hevc',
  [AssociationType.AV1_VIDEO_DUAL_UPLOAD]: 'av1',
}

/**
 * Which message this one is another copy of, if it is one. Phones send an HD or HEVC
 * version, or the motion of a motion photo, as a message of its own right after the
 * first, pointing back at it. Album items point at the album the same way, but are
 * pictures of their own.
 */
export function copyOf(message: proto.IMessage | null | undefined): { messageId: string; codec?: 'hevc' | 'av1' } | undefined {
  const association =
    message?.messageContextInfo?.messageAssociation ?? normalizeMessageContent(message)?.messageContextInfo?.messageAssociation
  const type = association?.associationType
  const messageId = association?.parentMessageKey?.id
  if (type == null || !COPY_ASSOCIATIONS.has(type) || !messageId) return undefined
  return { messageId, codec: VIDEO_CODECS[type] }
}

// Protobuf's own JSON form: bytes as base64, 64-bit numbers as strings.
export const encodeMessage = (message: WAMessage) => JSON.stringify(proto.WebMessageInfo.fromObject(message).toJSON())
export const decodeMessage = (text: string): WAMessage => proto.WebMessageInfo.fromObject(JSON.parse(text)) as WAMessage

/** Thrown for media WhatsApp's servers no longer have. */
export class MediaGoneError extends Error {
  constructor(
    message: string,
    /** What to tell the user. */
    readonly reason: WhatsAppFailure = 'error',
  ) {
    super(message)
  }
}

class TooLargeError extends Error {}

function downloadUrl(content: MediaContent): string {
  if (content.directPath) return getUrlFromDirectPath(content.directPath)
  if (content.url && isWhatsAppMediaHost(new URL(content.url).hostname)) return content.url
  throw new MediaGoneError('No download location', 'no-key')
}

function statusOf(e: unknown): number | undefined {
  const err = e as { output?: { statusCode?: number }; statusCode?: number }
  return err?.output?.statusCode ?? err?.statusCode
}

/** Turns WhatsApp's "not here any more" answers into MediaGoneError. An expired download URL gets 403. */
function gone(e: unknown): unknown {
  const status = statusOf(e)
  return status === 403 || status === 404 || status === 410 ? new MediaGoneError(`WhatsApp answered ${status}`) : e
}

/**
 * Streams a file that isn't encrypted, or a byte range of it (end exclusive). Redirects
 * may only lead to the same host or another WhatsApp media host, as in Baileys' own downloads.
 */
function plainStream(url: string, range?: { start: number; end: number }) {
  const host = new URL(url).host
  return getHttpStream(url, {
    headers: { Origin: DEFAULT_ORIGIN, ...(range && { Range: `bytes=${range.start}-${range.end - 1}` }) },
    isAllowedRedirect: (next) =>
      next.protocol === 'https:' && !next.username && !next.password && (next.host === host || (!next.port && isWhatsAppMediaHost(next.hostname))),
  })
}

/** Writes a stream of buffers as CHUNK_SIZE blobs. Returns the number of bytes written. */
async function storeChunks(userId: string, itemId: string, parts: AsyncIterable<Buffer | Uint8Array>): Promise<number> {
  const store = waDataStore()
  let pending: Buffer[] = []
  let pendingBytes = 0
  let index = 0
  let total = 0
  const write = async (chunk: Buffer) => {
    await store.set(waChunkKey(userId, itemId, index++), chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.length) as ArrayBuffer)
  }
  for await (const part of parts) {
    pending.push(Buffer.from(part))
    pendingBytes += part.length
    total += part.length
    while (pendingBytes >= CHUNK_SIZE) {
      const all = Buffer.concat(pending)
      await write(all.subarray(0, CHUNK_SIZE))
      pending = [all.subarray(CHUNK_SIZE)]
      pendingBytes = all.length - CHUNK_SIZE
    }
  }
  if (pendingBytes > 0 || index === 0) await write(Buffer.concat(pending))
  return total
}

function rangeReader(url: string, content: MediaContent, mediaType: MediaInfo['mediaType'], size: number): RangeReader {
  let keys: Awaited<ReturnType<typeof getMediaKeys>> | undefined
  return {
    size,
    async read(start, end) {
      let stream
      if (!content.mediaKey) stream = await plainStream(url, { start, end })
      else {
        keys ??= await getMediaKeys(content.mediaKey, mediaType)
        stream = await downloadEncryptedContent(url, keys, { startByte: start, endByte: end })
      }
      const parts: Buffer[] = []
      for await (const part of stream) parts.push(part as Buffer)
      const bytes = Buffer.concat(parts)
      if (bytes.length !== end - start) throw new Error(`Range ${start}-${end} returned ${bytes.length} bytes`)
      return bytes
    },
  }
}

export interface Downloaded {
  size: number
  cut?: { originalSize: number; originalDuration: number }
  duration?: number
}

/**
 * Downloads, decrypts and stores the media of a message. Files up to 200 MB are kept
 * whole; larger MP4 and QuickTime videos are cut at a keyframe to fit. Returns null for
 * anything else over the limit.
 *
 * Channel media isn't end-to-end encrypted: it comes without a media key, and the file
 * on WhatsApp's servers is checked against its SHA-256 instead.
 */
export async function downloadMedia(userId: string, itemId: string, info: MediaInfo): Promise<Downloaded | null> {
  const { content, mediaType } = info
  const plain = !content.mediaKey
  if (plain && !content.fileSha256?.length) throw new MediaGoneError('No media key', 'no-key')
  const url = downloadUrl(content)
  const size = Number(content.fileLength ?? 0)

  // Without an announced size, download in full and give up past the limit.
  if (size <= MAX_WHATSAPP_BYTES || !size) {
    try {
      const stream = plain
        ? await plainStream(url)
        : await downloadContentFromMessage({ mediaKey: content.mediaKey, directPath: content.directPath, url: content.url }, mediaType)
      const hash = plain ? createHash('sha256') : undefined
      let total = 0
      const limited = (async function* () {
        for await (const part of stream) {
          total += part.length
          if (total > MAX_WHATSAPP_BYTES) throw new TooLargeError()
          hash?.update(part)
          yield part as Buffer
        }
        if (hash && !hash.digest().equals(Buffer.from(content.fileSha256!))) throw new Error('SHA-256 mismatch')
      })()
      return { size: await storeChunks(userId, itemId, limited) }
    } catch (e) {
      if (e instanceof TooLargeError) return null
      throw gone(e)
    }
  }

  if (info.kind !== 'video') return null
  const reader = rangeReader(url, content, mediaType, size)
  try {
    const plan = await planCut(reader, MAX_WHATSAPP_BYTES)
    if (!plan) return null
    const written = await storeChunks(userId, itemId, cutBytes(plan, reader))
    return { size: written, duration: plan.duration, cut: { originalSize: size, originalDuration: plan.originalDuration } }
  } catch (e) {
    throw gone(e)
  }
}

/** What the encrypted file on WhatsApp's servers is, next to what the message says it should be. For diagnosing MAC mismatches. */
export async function inspectEncrypted(content: MediaContent) {
  const parts: Buffer[] = []
  for await (const part of await plainStream(downloadUrl(content))) parts.push(part as Buffer)
  const bytes = Buffer.concat(parts)
  const expected = content.fileEncSha256?.length ? Buffer.from(content.fileEncSha256) : undefined
  return {
    bytes: bytes.length,
    fileLength: Number(content.fileLength ?? 0),
    encSha256Matches: expected ? createHash('sha256').update(bytes).digest().equals(expected) : 'not in message',
    directPath: content.directPath?.split('?')[0],
  }
}

const THUMBNAIL_EDGE = 480

// Jimp decodes a photo into a full-size bitmap: a 12-megapixel photo takes some 250 MB
// while its thumbnail is made. One at a time keeps a run within its 1 GB of memory.
let rendering = Promise.resolve()
function oneAtATime<T>(task: () => Promise<T>): Promise<T> {
  const result = rendering.then(task)
  rendering = result.then(
    () => {},
    () => {},
  )
  return result
}

/**
 * WhatsApp's preview stored on its servers, which some messages carry instead of an
 * inline one. Encrypted with keys of its own, except in Channels; checked against its SHA-256.
 */
async function fetchPreview(info: MediaInfo): Promise<Buffer | undefined> {
  const content = info.content as proto.Message.IImageMessage
  if (info.kind === 'audio' || !content.thumbnailDirectPath) return undefined
  try {
    const url = getUrlFromDirectPath(content.thumbnailDirectPath)
    const stream = content.mediaKey
      ? await downloadEncryptedContent(url, await getMediaKeys(content.mediaKey, info.kind === 'image' ? 'thumbnail-image' : 'thumbnail-video'))
      : await plainStream(url)
    const parts: Buffer[] = []
    let total = 0
    for await (const part of stream) {
      total += part.length
      if (total > MAX_THUMBNAIL_BYTES) return undefined
      parts.push(part as Buffer)
    }
    const bytes = Buffer.concat(parts)
    const expected = content.thumbnailSha256
    if (expected?.length ? !createHash('sha256').update(bytes).digest().equals(Buffer.from(expected)) : !content.mediaKey) return undefined
    return bytes
  } catch {
    // A thumbnail is nice to have; the browser makes one for videos without.
    return undefined
  }
}

/** Stores a JPEG thumbnail: rendered from the image itself, or WhatsApp's own preview. */
export async function storeThumbnail(userId: string, itemId: string, info: MediaInfo, image?: Buffer): Promise<boolean> {
  let jpeg: Buffer | undefined
  if (image) {
    try {
      jpeg = await oneAtATime(async () => {
        const picture = await Jimp.read(image)
        picture.scaleToFit({ w: THUMBNAIL_EDGE, h: THUMBNAIL_EDGE })
        return picture.getBuffer('image/jpeg', { quality: 80 })
      })
    } catch {
      // Formats Jimp can't read fall back to WhatsApp's preview.
    }
  }
  const preview = (info.content as proto.Message.IImageMessage).jpegThumbnail
  if (!jpeg && preview?.length) jpeg = Buffer.from(preview)
  jpeg ??= await fetchPreview(info)
  if (!jpeg) return false
  await waDataStore().set(waThumbnailKey(userId, itemId), jpeg.buffer.slice(jpeg.byteOffset, jpeg.byteOffset + jpeg.length) as ArrayBuffer, {
    metadata: { type: 'image/jpeg' },
  })
  return true
}

/** Reads a stored file back (only used for images, to render their thumbnail). */
export async function readStored(userId: string, itemId: string, size: number): Promise<Buffer> {
  const store = waDataStore()
  const parts: Buffer[] = []
  for (let i = 0; i * CHUNK_SIZE < size; i++) {
    const chunk = await store.get(waChunkKey(userId, itemId, i), { type: 'arrayBuffer' })
    if (!chunk) throw new Error(`Chunk ${i} missing`)
    parts.push(Buffer.from(chunk))
  }
  return Buffer.concat(parts)
}
