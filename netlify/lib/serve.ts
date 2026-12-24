import type { Store } from '@netlify/blobs'
import { CHUNK_SIZE } from '../../shared/media'
import { error } from './http'
import { chunkKey, dataStore, getRecord, thumbnailKey } from './storage'

// Streamed function responses are capped at 20 MB, so a single response never
// carries more than this. Images fit entirely (MAX_IMAGE_BYTES is 16 MB); videos
// are fetched by the <video> element in ranges anyway.
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024

// The content of a media id never changes, so the browser may keep it.
export const CACHE_CONTROL = 'private, max-age=31536000, immutable'
// Shared through a feed or album, the same bytes may stop being visible to this URL
// (label removed, publication disabled), so a browser should check back now and then.
export const SHARED_CACHE_CONTROL = 'private, max-age=3600'

type ByteRange = { start: number; end: number }

/** Parses a single `bytes=` range. Multi-range requests are answered with the first range. */
function parseRange(header: string | null, size: number): ByteRange | 'invalid' | null {
  if (!header) return null
  const match = /^bytes=(\d*)-(\d*)/.exec(header.trim())
  if (!match || (match[1] === '' && match[2] === '')) return 'invalid'
  let start: number
  let end: number
  if (match[1] === '') {
    // Suffix range: the last N bytes.
    const suffix = Number(match[2])
    if (suffix === 0) return 'invalid'
    start = Math.max(0, size - suffix)
    end = size - 1
  } else {
    start = Number(match[1])
    end = match[2] === '' ? size - 1 : Math.min(Number(match[2]), size - 1)
  }
  if (start >= size || start > end) return 'invalid'
  return { start, end }
}

/** Where a file's chunks are: chunk `index` holds bytes from `index * CHUNK_SIZE` on. */
export interface ChunkSource {
  store: Store
  key: (index: number) => string
}

function streamBytes({ store, key }: ChunkSource, { start, end }: ByteRange, label: string): ReadableStream<Uint8Array> {
  let index = Math.floor(start / CHUNK_SIZE)
  const lastIndex = Math.floor(end / CHUNK_SIZE)
  return new ReadableStream({
    async pull(controller) {
      if (index > lastIndex) {
        controller.close()
        return
      }
      const chunk = await store.get(key(index), { type: 'arrayBuffer' })
      if (!chunk) {
        controller.error(new Error(`Chunk ${index} of ${label} is missing`))
        return
      }
      const chunkStart = index * CHUNK_SIZE
      const from = Math.max(start - chunkStart, 0)
      const to = Math.min(end - chunkStart + 1, chunk.byteLength)
      controller.enqueue(new Uint8Array(chunk, from, to - from))
      index++
    },
  })
}

export interface StoredFile {
  source: ChunkSource
  size: number
  type: string
  name: string
}

/** Serves a stored file's bytes, honouring Range requests. */
export function serveFile(file: StoredFile, req: Request, cacheControl = CACHE_CONTROL): Response {
  // Config's `method` can't list HEAD, so methods are filtered here instead.
  if (req.method !== 'GET' && req.method !== 'HEAD') return error(405, 'Method not allowed')
  const { size } = file
  const requested = parseRange(req.headers.get('range'), size)
  if (requested === 'invalid') {
    return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } })
  }

  const headers = new Headers({
    'Content-Type': file.type,
    'Accept-Ranges': 'bytes',
    'Cache-Control': cacheControl,
    // Older uploads may have a name that was cut in the middle of an emoji.
    'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(file.name.toWellFormed())}`,
    'X-Content-Type-Options': 'nosniff',
  })

  if (!requested && size <= MAX_RESPONSE_BYTES) {
    headers.set('Content-Length', String(size))
    const body = req.method === 'HEAD' ? null : streamBytes(file.source, { start: 0, end: size - 1 }, file.name)
    return new Response(body, { status: 200, headers })
  }

  // Either a range was requested, or the file is too large for one response and the
  // client gets a partial response it can continue from (media elements always do).
  const start = requested?.start ?? 0
  const end = Math.min(requested?.end ?? size - 1, start + MAX_RESPONSE_BYTES - 1)
  headers.set('Content-Range', `bytes ${start}-${end}/${size}`)
  headers.set('Content-Length', String(end - start + 1))
  const body = req.method === 'HEAD' ? null : streamBytes(file.source, { start, end }, file.name)
  return new Response(body, { status: 206, headers })
}

/** Serves a finished media item's bytes, honouring Range requests. */
export async function serveContent(ownerId: string, id: string, req: Request, cacheControl = CACHE_CONTROL): Promise<Response> {
  if (req.method !== 'GET' && req.method !== 'HEAD') return error(405, 'Method not allowed')
  const record = await getRecord(ownerId, id)
  if (!record || record.status !== 'ready') return error(404, 'Not found')
  const source = { store: dataStore(), key: (index: number) => chunkKey(ownerId, record.id, index) }
  return serveFile({ source, size: record.size, type: record.type, name: record.name }, req, cacheControl)
}

/**
 * Serves a media item's thumbnail. Thumbnail reads are edge-cached and may outlive a
 * delete by up to 60 s; the strongly consistent record decides whether the item exists.
 */
export async function serveThumbnail(ownerId: string, id: string, cacheControl = CACHE_CONTROL): Promise<Response> {
  if (!(await getRecord(ownerId, id))) return error(404, 'Not found')
  return serveStoredThumbnail(dataStore(), thumbnailKey(ownerId, id), cacheControl)
}

/** Serves a thumbnail blob, typed by its `type` metadata. */
export async function serveStoredThumbnail(store: Store, key: string, cacheControl = CACHE_CONTROL): Promise<Response> {
  const thumbnail = await store.getWithMetadata(key, { type: 'arrayBuffer' })
  if (!thumbnail) return error(404, 'Not found')

  return new Response(thumbnail.data, {
    headers: {
      'Content-Type': String(thumbnail.metadata.type ?? 'image/webp'),
      'Cache-Control': cacheControl,
      'X-Content-Type-Options': 'nosniff',
    },
  })
}
