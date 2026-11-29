// Upload logic shared by signed-in uploads (owner = Identity user id) and anonymous
// uploads (owner = ANONYMOUS_OWNER). The function files only decide who the owner is.
import {
  chunkCountFor,
  CHUNK_SIZE,
  kindOf,
  MAX_THUMBNAIL_BYTES,
  maxBytesFor,
  type CreateUploadRequest,
  type MediaRecord,
} from '../../shared/media'
import { error, json } from './http'
import { chunkKey, dataStore, getRecord, getRecordWithEtag, newMediaId, putRecord, replaceRecord, thumbnailKey } from './storage'

const optionalPositive = (value: unknown) =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined

export const UPLOAD_TOKEN_HEADER = 'x-upload-token'

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
}

function randomToken(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, '0')).join('')
}

/**
 * Anonymous uploads have no user to tie them to, so `createUpload` hands out a random
 * token and only its hash is stored. Every later request for the upload must present it.
 */
async function checkUploadToken(record: MediaRecord, req: Request): Promise<Response | null> {
  if (!record.uploadTokenHash) return null
  const token = req.headers.get(UPLOAD_TOKEN_HEADER)
  // Comparing hashes keeps the comparison independent of the secret's content.
  if (!token || (await sha256(token)) !== record.uploadTokenHash) return error(401, 'Missing or invalid upload token')
  return null
}

export async function createUpload(
  ownerId: string,
  req: Request,
  options: { imagesOnly?: boolean; withToken?: boolean } = {},
): Promise<Response> {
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
  if (!kind || (options.imagesOnly && kind !== 'image')) return error(415, `Unsupported file type: ${type || 'unknown'}`)
  if (typeof size !== 'number' || !Number.isInteger(size) || size <= 0) return error(400, 'Invalid file size')
  if (size > maxBytesFor(kind)) {
    return error(413, `${kind === 'image' ? 'Images' : 'Videos'} may be at most ${maxBytesFor(kind) / 1024 / 1024} MB`)
  }

  const uploadToken = options.withToken ? randomToken() : undefined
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
    uploadTokenHash: uploadToken && (await sha256(uploadToken)),
  }
  await putRecord(ownerId, record)

  return json({ id: record.id, chunkSize: CHUNK_SIZE, chunkCount: record.chunkCount, uploadToken }, 201)
}

export async function putChunk(ownerId: string, id: string, indexParam: string | undefined, req: Request): Promise<Response> {
  const index = Number(indexParam)
  const record = await getRecord(ownerId, id)
  if (!record) return error(404, 'Not found')
  const denied = await checkUploadToken(record, req)
  if (denied) return denied
  if (record.status !== 'uploading') return error(409, 'Upload already completed')
  if (!Number.isInteger(index) || index < 0 || index >= record.chunkCount) return error(400, 'Invalid chunk index')

  const isLast = index === record.chunkCount - 1
  const expected = isLast ? record.size - CHUNK_SIZE * (record.chunkCount - 1) : CHUNK_SIZE
  const data = await req.arrayBuffer()
  if (data.byteLength !== expected) {
    return error(400, `Chunk ${index} must be ${expected} bytes, got ${data.byteLength}`)
  }

  await dataStore().set(chunkKey(ownerId, id, index), data, { metadata: { size: data.byteLength } })
  return json({ ok: true })
}

const THUMBNAIL_TYPES = ['image/webp', 'image/jpeg']

export async function putThumbnail(ownerId: string, id: string, req: Request): Promise<Response> {
  const record = await getRecord(ownerId, id)
  if (!record) return error(404, 'Not found')
  const denied = await checkUploadToken(record, req)
  if (denied) return denied
  if (record.status !== 'uploading') return error(409, 'Upload already completed')

  const type = req.headers.get('content-type') ?? ''
  if (!THUMBNAIL_TYPES.includes(type)) return error(415, 'Thumbnail must be WebP or JPEG')
  const data = await req.arrayBuffer()
  if (data.byteLength === 0 || data.byteLength > MAX_THUMBNAIL_BYTES) return error(413, 'Thumbnail too large')

  await dataStore().set(thumbnailKey(ownerId, id), data, { metadata: { type } })
  return json({ ok: true })
}

export async function completeUpload(ownerId: string, id: string, req: Request): Promise<Response> {
  const current = await getRecordWithEtag(ownerId, id)
  if (!current) return error(404, 'Not found')
  const { record, etag } = current
  const denied = await checkUploadToken(record, req)
  if (denied) return denied
  if (record.status === 'ready') return json(record)

  // Chunks may have been uploaded in parallel, so the record cannot track them; check
  // each one now. Strong consistency so a chunk written a moment ago is visible.
  const store = dataStore()
  const indices = Array.from({ length: record.chunkCount }, (_, i) => i)
  const sizes = await Promise.all(
    indices.map(async (i) => {
      const meta = await store.getMetadata(chunkKey(ownerId, id, i), { consistency: 'strong' })
      return meta ? Number(meta.metadata.size) : null
    }),
  )
  const missing = indices.filter((i) => sizes[i] === null)
  if (missing.length > 0) return json({ error: 'Missing chunks', missing }, 409)
  const total = sizes.reduce<number>((sum, size) => sum + (size ?? 0), 0)
  if (total !== record.size) return error(409, `Uploaded ${total} bytes, expected ${record.size}`)

  const thumbnail = await store.getMetadata(thumbnailKey(ownerId, id), { consistency: 'strong' })
  // The token has done its job; a finished upload accepts no more writes anyway.
  const { uploadTokenHash: _, ...rest } = record
  const ready: MediaRecord = { ...rest, status: 'ready', hasThumbnail: !!thumbnail, completedAt: new Date().toISOString() }
  // Conditional, so an upload deleted while this check ran is not brought back.
  if (!(await replaceRecord(ownerId, ready, etag))) return error(409, 'Upload was changed or deleted meanwhile')

  // Anonymous uploaders cannot read anything back, so they only learn that it worked.
  return json(record.uploadTokenHash ? { id: ready.id, status: ready.status } : ready)
}
