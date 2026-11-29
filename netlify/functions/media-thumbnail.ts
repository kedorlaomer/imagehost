import type { Config, Context } from '@netlify/functions'
import { error, requireUser } from '../lib/http'
import { dataStore, isMediaId, thumbnailKey } from '../lib/storage'

export default async (_req: Request, context: Context) => {
  const user = await requireUser()
  if (user instanceof Response) return user

  const { id } = context.params
  if (!isMediaId(id)) return error(404, 'Not found')

  const thumbnail = await dataStore().getWithMetadata(thumbnailKey(user.id, id), { type: 'arrayBuffer' })
  if (!thumbnail) return error(404, 'Not found')

  return new Response(thumbnail.data, {
    headers: {
      'Content-Type': String(thumbnail.metadata.type ?? 'image/webp'),
      'Cache-Control': 'private, max-age=31536000, immutable',
      'X-Content-Type-Options': 'nosniff',
    },
  })
}

export const config: Config = {
  path: '/api/media/:id/thumbnail',
  method: 'GET',
}
