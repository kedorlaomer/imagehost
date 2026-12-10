import { kindOf, maxBytesFor, type CreateUploadRequest, type MediaKind, type MediaRecord } from '../shared/media'

const PARALLEL_CHUNKS = 3
const MAX_ATTEMPTS = 4
const THUMBNAIL_EDGE = 480

export class UploadError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message)
  }
}

async function api<T>(path: string, init: RequestInit): Promise<T> {
  const res = await fetch(path, { credentials: 'same-origin', ...init })
  if (!res.ok) {
    const body = await res.json().catch(() => ({}))
    throw new UploadError(body.error ?? `${init.method ?? 'GET'} ${path} failed (${res.status})`, res.status)
  }
  return res.json()
}

async function withRetry<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn()
    } catch (e) {
      // 4xx responses won't get better by retrying; network errors, 5xx and rate limits might.
      if (attempt >= MAX_ATTEMPTS || (e instanceof UploadError && e.status < 500 && e.status !== 429)) throw e
      await new Promise((r) => setTimeout(r, 500 * 2 ** attempt))
    }
  }
}

interface Preview {
  thumbnail: Blob | null
  width?: number
  height?: number
  duration?: number
}

function encode(canvas: HTMLCanvasElement, type: string): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob(resolve, type, 0.8))
}

async function drawThumbnail(source: CanvasImageSource, width: number, height: number): Promise<Blob | null> {
  const scale = Math.min(1, THUMBNAIL_EDGE / Math.max(width, height))
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(width * scale))
  canvas.height = Math.max(1, Math.round(height * scale))
  canvas.getContext('2d')!.drawImage(source, 0, 0, canvas.width, canvas.height)
  // Safari can't encode WebP and silently falls back to PNG, which the server rejects.
  const webp = await encode(canvas, 'image/webp')
  return webp?.type === 'image/webp' ? webp : encode(canvas, 'image/jpeg')
}

async function imagePreview(file: File): Promise<Preview> {
  const bitmap = await createImageBitmap(file)
  try {
    return { thumbnail: await drawThumbnail(bitmap, bitmap.width, bitmap.height), width: bitmap.width, height: bitmap.height }
  } finally {
    bitmap.close()
  }
}

async function videoPreview(file: File): Promise<Preview> {
  const url = URL.createObjectURL(file)
  try {
    return await videoPreviewOf(url)
  } finally {
    URL.revokeObjectURL(url)
  }
}

/** Dimensions, duration and a thumbnail of the video at `url`, which must be same-origin or a blob URL. */
export async function videoPreviewOf(url: string): Promise<Preview> {
  const video = document.createElement('video')
  video.muted = true
  video.playsInline = true
  video.preload = 'auto'
  try {
    await new Promise<void>((resolve, reject) => {
      video.onloadeddata = () => resolve()
      video.onerror = () => reject(new Error('Browser cannot decode this video'))
      video.src = url
    })
    const { videoWidth: width, videoHeight: height, duration } = video
    // Seek a little way in to skip black first frames.
    await new Promise<void>((resolve) => {
      video.onseeked = () => resolve()
      video.currentTime = Math.min(1, duration / 4 || 0)
    })
    return { thumbnail: await drawThumbnail(video, width, height), width, height, duration }
  } finally {
    // Lets the browser drop the buffered video at once.
    video.removeAttribute('src')
    video.load()
  }
}

/** A thumbnail is nice to have; a file the browser can't decode is still uploaded. */
async function preview(file: File, kind: MediaKind): Promise<Preview> {
  try {
    return await (kind === 'image' ? imagePreview(file) : videoPreview(file))
  } catch {
    return { thumbnail: null }
  }
}

export function validate(file: File, options: { imagesOnly?: boolean } = {}): string | null {
  const kind = kindOf(file.type)
  if (!kind || (options.imagesOnly && kind !== 'image')) return `${file.name}: unsupported type ${file.type || '(unknown)'}`
  if (file.size === 0) return `${file.name}: file is empty`
  if (file.size > maxBytesFor(kind)) return `${file.name}: larger than ${maxBytesFor(kind) / 1024 / 1024} MB`
  return null
}

interface CreatedUpload {
  id: string
  chunkSize: number
  chunkCount: number
  /** Only for anonymous uploads: authorizes the remaining requests of this upload. */
  uploadToken?: string
}

/** Signed-in uploads end up in the user's gallery; anonymous ones are write-only. */
export function uploadFile(file: File, onProgress: (fraction: number) => void): Promise<MediaRecord> {
  return upload('/api/uploads', file, onProgress)
}

export async function uploadAnonymously(file: File, onProgress: (fraction: number) => void): Promise<void> {
  await upload('/api/anonymous/uploads', file, onProgress)
}

async function upload<T>(base: string, file: File, onProgress: (fraction: number) => void): Promise<T> {
  const kind = kindOf(file.type)
  if (!kind) throw new UploadError(`Unsupported type ${file.type}`, 415)

  const { thumbnail, ...dimensions } = await preview(file, kind)
  const request: CreateUploadRequest = { name: file.name, type: file.type, size: file.size, ...dimensions }
  const { id, chunkSize, chunkCount, uploadToken } = await api<CreatedUpload>(base, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(request),
  })
  const tokenHeader: Record<string, string> = uploadToken ? { 'X-Upload-Token': uploadToken } : {}

  if (thumbnail) {
    await withRetry(() =>
      api(`${base}/${id}/thumbnail`, {
        method: 'PUT',
        headers: { 'Content-Type': thumbnail.type, ...tokenHeader },
        body: thumbnail,
      }),
    )
  }

  let done = 0
  let next = 0
  onProgress(0)
  const worker = async () => {
    while (next < chunkCount) {
      const index = next++
      const body = file.slice(index * chunkSize, Math.min(file.size, (index + 1) * chunkSize))
      await withRetry(() =>
        api(`${base}/${id}/chunks/${index}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/octet-stream', ...tokenHeader },
          body,
        }),
      )
      onProgress(++done / chunkCount)
    }
  }
  await Promise.all(Array.from({ length: Math.min(PARALLEL_CHUNKS, chunkCount) }, worker))

  return withRetry(() => api<T>(`${base}/${id}/complete`, { method: 'POST', headers: tokenHeader }))
}
