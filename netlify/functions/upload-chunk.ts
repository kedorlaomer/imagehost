import type { Config, Context } from '@netlify/functions'
import { CHUNK_SIZE } from '../../shared/media'
import { checkOrigin, error, json, requireUser } from '../lib/http'
import { chunkKey, dataStore, getRecord, isMediaId } from '../lib/storage'

export default async (req: Request, context: Context) => {
  const forbidden = checkOrigin(req)
  if (forbidden) return forbidden
  const user = await requireUser()
  if (user instanceof Response) return user

  const { id } = context.params
  const index = Number(context.params.index)
  if (!isMediaId(id)) return error(404, 'Not found')

  const record = await getRecord(user.id, id)
  if (!record) return error(404, 'Not found')
  if (record.status !== 'uploading') return error(409, 'Upload already completed')
  if (!Number.isInteger(index) || index < 0 || index >= record.chunkCount) return error(400, 'Invalid chunk index')

  const isLast = index === record.chunkCount - 1
  const expected = isLast ? record.size - CHUNK_SIZE * (record.chunkCount - 1) : CHUNK_SIZE
  const data = await req.arrayBuffer()
  if (data.byteLength !== expected) {
    return error(400, `Chunk ${index} must be ${expected} bytes, got ${data.byteLength}`)
  }

  await dataStore().set(chunkKey(user.id, id, index), data, { metadata: { size: data.byteLength } })
  return json({ ok: true })
}

export const config: Config = {
  path: '/api/uploads/:id/chunks/:index',
  method: 'PUT',
}
