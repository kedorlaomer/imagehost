import type { Config, Context } from '@netlify/functions'
import { checkOrigin, error, json, requireUser } from '../lib/http'
import { chunkKey, dataStore, getRecord, isMediaId, putRecord, thumbnailKey } from '../lib/storage'

export default async (req: Request, context: Context) => {
  const forbidden = checkOrigin(req)
  if (forbidden) return forbidden
  const user = await requireUser()
  if (user instanceof Response) return user

  const { id } = context.params
  if (!isMediaId(id)) return error(404, 'Not found')
  const record = await getRecord(user.id, id)
  if (!record) return error(404, 'Not found')
  if (record.status === 'ready') return json(record)

  // Chunks may have been uploaded in parallel, so the record cannot track them; check
  // each one now. Strong consistency so a chunk written a moment ago is visible.
  const store = dataStore()
  const indices = Array.from({ length: record.chunkCount }, (_, i) => i)
  const sizes = await Promise.all(
    indices.map(async (i) => {
      const meta = await store.getMetadata(chunkKey(user.id, id, i), { consistency: 'strong' })
      return meta ? Number(meta.metadata.size) : null
    }),
  )
  const missing = indices.filter((i) => sizes[i] === null)
  if (missing.length > 0) return json({ error: 'Missing chunks', missing }, 409)
  const total = sizes.reduce<number>((sum, size) => sum + (size ?? 0), 0)
  if (total !== record.size) return error(409, `Uploaded ${total} bytes, expected ${record.size}`)

  const thumbnail = await store.getMetadata(thumbnailKey(user.id, id), { consistency: 'strong' })
  const ready = { ...record, status: 'ready' as const, hasThumbnail: !!thumbnail, completedAt: new Date().toISOString() }
  await putRecord(user.id, ready)
  return json(ready)
}

export const config: Config = {
  path: '/api/uploads/:id/complete',
  method: 'POST',
}
