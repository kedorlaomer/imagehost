import type { Config, Context } from '@netlify/functions'
import { MAX_THUMBNAIL_BYTES } from '../../shared/media'
import { checkOrigin, error, json, requireUser } from '../lib/http'
import { dataStore, getRecord, isMediaId, thumbnailKey } from '../lib/storage'

const THUMBNAIL_TYPES = ['image/webp', 'image/jpeg']

export default async (req: Request, context: Context) => {
  const forbidden = checkOrigin(req)
  if (forbidden) return forbidden
  const user = await requireUser()
  if (user instanceof Response) return user

  const { id } = context.params
  if (!isMediaId(id)) return error(404, 'Not found')
  const record = await getRecord(user.id, id)
  if (!record) return error(404, 'Not found')
  if (record.status !== 'uploading') return error(409, 'Upload already completed')

  const type = req.headers.get('content-type') ?? ''
  if (!THUMBNAIL_TYPES.includes(type)) return error(415, 'Thumbnail must be WebP or JPEG')
  const data = await req.arrayBuffer()
  if (data.byteLength === 0 || data.byteLength > MAX_THUMBNAIL_BYTES) return error(413, 'Thumbnail too large')

  await dataStore().set(thumbnailKey(user.id, id), data, { metadata: { type } })
  return json({ ok: true })
}

export const config: Config = {
  path: '/api/uploads/:id/thumbnail',
  method: 'PUT',
}
