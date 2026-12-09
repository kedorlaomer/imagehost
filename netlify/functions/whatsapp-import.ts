import type { Config, Context } from '@netlify/functions'
import { CHUNK_SIZE, IMAGE_TYPES, MAX_IMAGE_BYTES, VIDEO_TYPES, chunkCountFor, kindOf, type MediaRecord } from '../../shared/media'
import { checkOrigin, error, json, requireUser } from '../lib/http'
import { chunkKey, dataStore, getRecord, newMediaId, putRecord, thumbnailKey } from '../lib/storage'
import { findItem } from '../lib/whatsapp/items'
import { indexStore, isItemId, waChunkKey, waDataStore, waThumbnailKey } from '../lib/whatsapp/store'

// Copies a WhatsApp image or video into the user's gallery, where it can be labelled and
// published like an upload. The copy is independent: unlinking WhatsApp keeps it.
export default async (req: Request, context: Context) => {
  const forbidden = checkOrigin(req)
  if (forbidden) return forbidden
  const user = await requireUser()
  if (user instanceof Response) return user
  const { id } = context.params
  if (!isItemId(id)) return error(404, 'Not found')
  const item = await findItem(user.id, id, req)
  if (!item || item.state !== 'ready') return error(404, 'Not found')

  const importsKey = `${user.id}/imports`
  const imports = await indexStore().getWithMetadata(importsKey, { type: 'json' })
  const existing = (imports?.data as Record<string, string> | undefined)?.[id]
  if (existing) {
    const record = await getRecord(user.id, existing)
    if (record) return json(record)
  }

  const kind = kindOf(item.type)
  if (!kind || ![...IMAGE_TYPES, ...VIDEO_TYPES].includes(item.type as never)) {
    return error(415, 'Only images and videos in a format the gallery supports can be imported')
  }
  if (kind === 'image' && item.size > MAX_IMAGE_BYTES) return error(413, 'Image is too large for the gallery')

  // Chunks have the same size in both stores, so they are copied one to one.
  const mediaId = newMediaId()
  const from = waDataStore()
  const to = dataStore()
  const count = chunkCountFor(item.size)
  for (let i = 0; i < count; i++) {
    const chunk = await from.get(waChunkKey(user.id, id, i), { type: 'arrayBuffer' })
    if (!chunk) return error(500, `Chunk ${i} is missing`)
    await to.set(chunkKey(user.id, mediaId, i), chunk, { metadata: { size: chunk.byteLength } })
  }
  if (item.hasThumbnail) {
    const thumbnail = await from.getWithMetadata(waThumbnailKey(user.id, id), { type: 'arrayBuffer' })
    if (thumbnail) await to.set(thumbnailKey(user.id, mediaId), thumbnail.data, { metadata: thumbnail.metadata })
  }
  const now = new Date().toISOString()
  const extension = item.type.split('/')[1] ?? 'bin'
  const record: MediaRecord = {
    id: mediaId,
    name: `WhatsApp ${item.sentAt.slice(0, 19).replace('T', ' ')}.${extension}`,
    type: item.type,
    kind,
    size: item.size,
    chunkCount: Math.max(1, Math.ceil(item.size / CHUNK_SIZE)),
    status: 'ready',
    createdAt: now,
    completedAt: now,
    hasThumbnail: item.hasThumbnail,
    width: item.width,
    height: item.height,
    duration: kind === 'video' ? item.duration : undefined,
  }
  await putRecord(user.id, record)

  // Remembered so the tab can show what's already imported. Best effort: losing a race
  // here only means the item could be imported twice.
  const next = { ...((imports?.data as Record<string, string> | undefined) ?? {}), [id]: mediaId }
  if (imports?.etag) await indexStore().setJSON(importsKey, next, { onlyIfMatch: imports.etag })
  else await indexStore().setJSON(importsKey, next, { onlyIfNew: true })
  return json(record, 201)
}

export const config: Config = {
  path: '/api/whatsapp/media/:id/import',
  method: 'POST',
}
