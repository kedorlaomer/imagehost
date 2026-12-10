import type { Config, Context } from '@netlify/functions'
import { MAX_THUMBNAIL_BYTES } from '../../shared/media'
import { checkOrigin, error, json, requireUser } from '../lib/http'
import { findItem } from '../lib/whatsapp/items'
import { isItemId, updateState, waDataStore, waThumbnailKey } from '../lib/whatsapp/store'
import { ensureRun } from '../lib/whatsapp/trigger'

const THUMBNAIL_TYPES = ['image/webp', 'image/jpeg']

// Stores a thumbnail the browser rendered from a downloaded video that came without
// one. Only the sync run writes the index, so it is asked to mark the item, like a retry.
export default async (req: Request, context: Context) => {
  const forbidden = checkOrigin(req)
  if (forbidden) return forbidden
  const user = await requireUser()
  if (user instanceof Response) return user
  const { id } = context.params
  if (!isItemId(id)) return error(404, 'Not found')
  const item = await findItem(user.id, id, req)
  if (!item || item.kind !== 'video' || item.state !== 'ready') return error(404, 'Not found')
  if (item.hasThumbnail) return error(409, 'Already has a thumbnail')

  const type = req.headers.get('content-type') ?? ''
  if (!THUMBNAIL_TYPES.includes(type)) return error(415, 'Thumbnail must be WebP or JPEG')
  const data = await req.arrayBuffer()
  if (data.byteLength === 0 || data.byteLength > MAX_THUMBNAIL_BYTES) return error(413, 'Thumbnail too large')

  // Stored first, so the item is never marked before its thumbnail exists.
  await waDataStore().set(waThumbnailKey(user.id, id), data, { metadata: { type } })
  const state = await updateState(user.id, (s) =>
    s.phase !== 'linked' ? null : { ...s, thumbnails: [...new Set([...(s.thumbnails ?? []), id])].slice(-200) },
  )
  if (state.phase !== 'linked') return error(409, 'WhatsApp is not linked')
  await ensureRun(user.id, new URL(req.url).origin)
  return json({ ok: true }, 202)
}

export const config: Config = {
  path: '/api/whatsapp/media/:id/video-thumbnail',
  method: 'PUT',
}
