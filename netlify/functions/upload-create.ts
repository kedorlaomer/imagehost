import type { Config } from '@netlify/functions'
import { chunkCountFor, CHUNK_SIZE, kindOf, maxBytesFor, type CreateUploadRequest, type MediaRecord } from '../../shared/media'
import { checkOrigin, error, json, requireUser } from '../lib/http'
import { newMediaId, putRecord } from '../lib/storage'

const optionalPositive = (value: unknown) =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined

export default async (req: Request) => {
  const forbidden = checkOrigin(req)
  if (forbidden) return forbidden
  const user = await requireUser()
  if (user instanceof Response) return user

  let body: Partial<CreateUploadRequest>
  try {
    body = await req.json()
  } catch {
    return error(400, 'Invalid JSON')
  }

  const name = typeof body.name === 'string' ? body.name.trim().slice(0, 200) : ''
  const type = typeof body.type === 'string' ? body.type : ''
  const size = body.size
  const kind = kindOf(type)
  if (!name) return error(400, 'Missing file name')
  if (!kind) return error(415, `Unsupported file type: ${type || 'unknown'}`)
  if (typeof size !== 'number' || !Number.isInteger(size) || size <= 0) return error(400, 'Invalid file size')
  if (size > maxBytesFor(kind)) {
    return error(413, `${kind === 'image' ? 'Images' : 'Videos'} may be at most ${maxBytesFor(kind) / 1024 / 1024} MB`)
  }

  const record: MediaRecord = {
    id: newMediaId(),
    name,
    type,
    kind,
    size,
    chunkCount: chunkCountFor(size),
    status: 'uploading',
    createdAt: new Date().toISOString(),
    hasThumbnail: false,
    width: optionalPositive(body.width),
    height: optionalPositive(body.height),
    duration: kind === 'video' ? optionalPositive(body.duration) : undefined,
  }
  await putRecord(user.id, record)

  return json({ id: record.id, chunkSize: CHUNK_SIZE, chunkCount: record.chunkCount }, 201)
}

export const config: Config = {
  path: '/api/uploads',
  method: 'POST',
}
