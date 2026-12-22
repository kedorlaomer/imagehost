import type { Config, Context } from '@netlify/functions'
import { error } from '../lib/http'
import { itemOwner, resolvePublication } from '../lib/labels'
import { serveContent, serveThumbnail, SHARED_CACHE_CONTROL } from '../lib/serve'
import { isMediaId } from '../lib/storage'

// Serves a labelled item to whoever may see the feed or album it is published in.
// The URL carries the publication's token, so rotating the token revokes file links too.
export default async (req: Request, context: Context) => {
  const { id, media, part } = context.params
  if (!isMediaId(media) || (part !== 'content' && part !== 'thumbnail')) return error(404, 'Not found')
  const found = await resolvePublication(id, new URL(req.url).searchParams.get('token'))
  // Only items on the label, and their own uploader's: an admin can put anybody's media
  // on a label, so the file may not be under the label owner's prefix. Serving checks
  // that the media itself still exists.
  const item = found?.label.items.find((item) => item.mediaId === media)
  if (!found || !item) return error(404, 'Not found')
  const ownerId = itemOwner(found.ownerId, item)
  return part === 'content' ? serveContent(ownerId, media, req, SHARED_CACHE_CONTROL) : serveThumbnail(ownerId, media, SHARED_CACHE_CONTROL)
}

export const config: Config = {
  path: '/api/public/:id/media/:media/:part',
}
