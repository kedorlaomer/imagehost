import type { Config, Context } from '@netlify/functions'
import { CHUNK_SIZE, type MediaRecord } from '../../shared/media'
import { error, requireUser } from '../lib/http'
import { chunkKey, dataStore, getRecord, isMediaId } from '../lib/storage'

// Streamed function responses are capped at 20 MB, so a single response never
// carries more than this. Images fit entirely (MAX_IMAGE_BYTES is 16 MB); videos
// are fetched by the <video> element in ranges anyway.
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024

// The content of a media id never changes, so the browser may keep it.
const CACHE_CONTROL = 'private, max-age=31536000, immutable'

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

function streamBytes(userId: string, record: MediaRecord, { start, end }: ByteRange): ReadableStream<Uint8Array> {
  const store = dataStore()
  let index = Math.floor(start / CHUNK_SIZE)
  const lastIndex = Math.floor(end / CHUNK_SIZE)
  return new ReadableStream({
    async pull(controller) {
      if (index > lastIndex) {
        controller.close()
        return
      }
      const chunk = await store.get(chunkKey(userId, record.id, index), { type: 'arrayBuffer' })
      if (!chunk) {
        controller.error(new Error(`Chunk ${index} of ${record.id} is missing`))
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

export default async (req: Request, context: Context) => {
  // Config's `method` can't list HEAD, so methods are filtered here instead.
  if (req.method !== 'GET' && req.method !== 'HEAD') return error(405, 'Method not allowed')
  const user = await requireUser()
  if (user instanceof Response) return user

  const { id } = context.params
  if (!isMediaId(id)) return error(404, 'Not found')
  const record = await getRecord(user.id, id)
  if (!record || record.status !== 'ready') return error(404, 'Not found')

  const requested = parseRange(req.headers.get('range'), record.size)
  if (requested === 'invalid') {
    return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${record.size}` } })
  }

  const headers = new Headers({
    'Content-Type': record.type,
    'Accept-Ranges': 'bytes',
    'Cache-Control': CACHE_CONTROL,
    'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(record.name)}`,
    'X-Content-Type-Options': 'nosniff',
  })

  if (!requested && record.size <= MAX_RESPONSE_BYTES) {
    headers.set('Content-Length', String(record.size))
    const body = req.method === 'HEAD' ? null : streamBytes(user.id, record, { start: 0, end: record.size - 1 })
    return new Response(body, { status: 200, headers })
  }

  // Either a range was requested, or the file is too large for one response and the
  // client gets a partial response it can continue from (media elements always do).
  const start = requested?.start ?? 0
  const end = Math.min(requested?.end ?? record.size - 1, start + MAX_RESPONSE_BYTES - 1)
  headers.set('Content-Range', `bytes ${start}-${end}/${record.size}`)
  headers.set('Content-Length', String(end - start + 1))
  const body = req.method === 'HEAD' ? null : streamBytes(user.id, record, { start, end })
  return new Response(body, { status: 206, headers })
}

export const config: Config = {
  path: '/api/media/:id/content',
}
