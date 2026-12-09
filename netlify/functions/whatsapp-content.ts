import type { Config, Context } from '@netlify/functions'
import { error, requireUser } from '../lib/http'
import { serveFile, serveStoredThumbnail } from '../lib/serve'
import { findItem } from '../lib/whatsapp/items'
import { isItemId, waChunkKey, waDataStore, waThumbnailKey } from '../lib/whatsapp/store'

// /api/whatsapp/media/:id/content serves the file, /thumbnail its thumbnail. Both are
// looked up under the caller's own prefix, so another user's id simply isn't found.
export default async (req: Request, context: Context) => {
  const user = await requireUser()
  if (user instanceof Response) return user
  const { id } = context.params
  const part = new URL(req.url).pathname.split('/').pop()
  if (!isItemId(id)) return error(404, 'Not found')
  const item = await findItem(user.id, id, req)
  if (!item) return error(404, 'Not found')

  if (part === 'thumbnail') {
    if (!item.hasThumbnail) return error(404, 'Not found')
    return serveStoredThumbnail(waDataStore(), waThumbnailKey(user.id, id))
  }
  if (part !== 'content' || item.state !== 'ready') return error(404, 'Not found')
  const source = { store: waDataStore(), key: (index: number) => waChunkKey(user.id, id, index) }
  return serveFile({ source, size: item.size, type: item.type, name: fileName(item.id, item.type) }, req)
}

function fileName(id: string, type: string): string {
  const extension = type.split('/')[1]?.split(/[;+]/)[0] ?? 'bin'
  return `whatsapp-${id.slice(0, 12)}.${extension}`
}

// The two paths are listed rather than matched as `:id/:part`: a catch-all here takes the
// POSTs meant for the import and retry functions on Netlify, which then answer 404. No
// `method`, because it can't list HEAD; serveFile turns away anything else.
export const config: Config = {
  path: ['/api/whatsapp/media/:id/content', '/api/whatsapp/media/:id/thumbnail'],
}
