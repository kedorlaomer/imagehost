import {
  kindOf,
  maxBytesFor,
  maxSizeLabel,
  type CreateUploadRequest,
  type MediaKind,
  type MediaRecord,
  type UploadStatus,
} from '../shared/media'
import { accessToken, LoginExpired, expireLogin, renewLogin } from './renewLogin'
import { fileKey, forgetUpload, rememberUpload, unfinishedUpload } from './unfinishedUploads'

const PARALLEL_CHUNKS = 3
/** Anonymous uploads are small and give up after this many attempts; signed-in ones don't. */
const MAX_ATTEMPTS = 4
const MAX_WAIT_MS = 30_000
/** A login renewed this often for one request without being accepted won't be. */
const MAX_RENEWALS = 3
const THUMBNAIL_EDGE = 480
/** A video that hasn't produced a frame by then (a stuck decoder or download, say) is given up on. */
const VIDEO_PREVIEW_MS = 20_000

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

/** 4xx responses won't get better by retrying; network errors, 5xx and rate limits might. */
const isFinal = (e: unknown) => e instanceof UploadError && e.status < 500 && e.status !== 429

/** Waits, but no longer than until the network is back. Throws once `signal` is aborted. */
function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const done = () => {
      clearTimeout(timer)
      removeEventListener('online', done)
      signal?.removeEventListener('abort', done)
      if (signal?.aborted) reject(signal.reason)
      else resolve()
    }
    const timer = setTimeout(done, ms)
    addEventListener('online', done)
    signal?.addEventListener('abort', done)
  })
}

type Retry = <T>(fn: () => Promise<T>) => Promise<T>

const retryAFewTimes: Retry = async (fn) => {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn()
    } catch (e) {
      if (attempt >= MAX_ATTEMPTS || isFinal(e)) throw e
      await pause(500 * 2 ** attempt)
    }
  }
}

/**
 * Retries for as long as it takes, since a large upload outlives a dropped connection and
 * the login it was started with. `onInterrupted` hears when it stalls and goes on again.
 */
function retryUntilAborted(signal: AbortSignal, onInterrupted: (interrupted: boolean) => void): Retry {
  return async (fn) => {
    let renewals = 0
    for (let attempt = 1; ; attempt++) {
      const token = accessToken()
      try {
        const result = await fn()
        onInterrupted(false)
        return result
      } catch (e) {
        signal.throwIfAborted()
        if (e instanceof UploadError && e.status === 401) {
          if (renewals >= MAX_RENEWALS) throw expireLogin()
          try {
            await renewLogin(token)
            renewals++
            continue
          } catch (failure) {
            if (failure instanceof LoginExpired) throw failure
          }
        } else if (isFinal(e)) throw e
        // One hiccup isn't worth mentioning.
        if (attempt > 1) onInterrupted(true)
        await pause(Math.min(MAX_WAIT_MS, 500 * 2 ** attempt), signal)
      }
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
  let timer: ReturnType<typeof setTimeout> | undefined
  const tooLate = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('The video took too long to load')), VIDEO_PREVIEW_MS)
  })
  try {
    const loaded = new Promise<void>((resolve, reject) => {
      video.onloadeddata = () => resolve()
      video.onerror = () => reject(new Error('Browser cannot decode this video'))
      video.src = url
    })
    await Promise.race([loaded, tooLate])
    const { videoWidth: width, videoHeight: height, duration } = video
    // Seek a little way in to skip black first frames.
    const seeked = new Promise<void>((resolve) => {
      video.onseeked = () => resolve()
      video.currentTime = Math.min(1, duration / 4 || 0)
    })
    await Promise.race([seeked, tooLate])
    return { thumbnail: await drawThumbnail(video, width, height), width, height, duration }
  } finally {
    clearTimeout(timer)
    // Lets the browser drop the buffered video at once.
    video.removeAttribute('src')
    video.load()
  }
}

/** A thumbnail is nice to have; a file the browser can't decode, or not in time, is still uploaded. */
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
  if (file.size > maxBytesFor(kind)) return `${file.name}: larger than ${maxSizeLabel(kind)}`
  return null
}

interface CreatedUpload {
  id: string
  chunkSize: number
  chunkCount: number
  /** Only for anonymous uploads: authorizes the remaining requests of this upload. */
  uploadToken?: string
}

interface UploadOptions {
  signal: AbortSignal
  onProgress: (fraction: number) => void
  /** The upload stalled and is being retried, or goes on again. */
  onInterrupted: (interrupted: boolean) => void
}

/**
 * Uploads to the user's gallery. If this browser has already sent part of the file, only
 * the rest is sent; if it fails or the page is closed, that goes for the next time too.
 */
export async function uploadFile(userId: string, file: File, options: UploadOptions): Promise<MediaRecord> {
  const { signal, onProgress, onInterrupted } = options
  const base = '/api/uploads'
  const key = fileKey(userId, file)
  const retry = retryUntilAborted(signal, onInterrupted)
  signal.throwIfAborted()
  try {
    const { thumbnail, request } = await prepare(file)
    signal.throwIfAborted()
    let id = unfinishedUpload(key)
    const started = id ? await retry(() => findUpload(`${base}/${id}`, signal)) : null
    let status = started
    if (!status) {
      const created = await retry(() => createUpload(base, request, signal))
      id = created.id
      rememberUpload(key, id)
      status = { ...created, received: [], hasThumbnail: false }
    }
    const record = await send<MediaRecord>({
      url: `${base}/${id}`,
      file,
      thumbnail: status.hasThumbnail ? null : thumbnail,
      status,
      retry,
      onProgress,
      signal,
    })
    forgetUpload(key)
    return record
  } catch (e) {
    // Refused for good, so going on with it next time would only be refused again.
    if (isFinal(e)) forgetUpload(key)
    throw e
  }
}

/** Forgets an upload that was cancelled and deletes what has arrived of it. */
export function discardUpload(userId: string, file: File): void {
  const key = fileKey(userId, file)
  const id = unfinishedUpload(key)
  forgetUpload(key)
  // If this doesn't get through, the daily cleanup deletes the upload once it is too old.
  if (id) fetch(`/api/media/${id}`, { method: 'DELETE', credentials: 'same-origin' }).catch(() => {})
}

/** Anonymous uploads are write-only: nothing comes back but whether it worked. */
export async function uploadAnonymously(file: File, onProgress: (fraction: number) => void): Promise<void> {
  const base = '/api/anonymous/uploads'
  const { thumbnail, request } = await prepare(file)
  const { id, uploadToken, ...sizes } = await createUpload(base, request)
  await send({
    url: `${base}/${id}`,
    file,
    thumbnail,
    status: { ...sizes, received: [], hasThumbnail: false },
    headers: uploadToken ? { 'X-Upload-Token': uploadToken } : {},
    retry: retryAFewTimes,
    onProgress,
  })
}

async function prepare(file: File): Promise<{ thumbnail: Blob | null; request: CreateUploadRequest }> {
  const kind = kindOf(file.type)
  if (!kind) throw new UploadError(`Unsupported type ${file.type}`, 415)
  const { thumbnail, ...dimensions } = await preview(file, kind)
  return { thumbnail, request: { name: file.name, type: file.type, size: file.size, ...dimensions } }
}

const createUpload = (base: string, request: CreateUploadRequest, signal?: AbortSignal) =>
  api<CreatedUpload>(base, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(request),
    signal,
  })

/** How far an upload got, or null if the server no longer has it. */
async function findUpload(url: string, signal: AbortSignal): Promise<UploadStatus | null> {
  try {
    return await api<UploadStatus>(url, { signal })
  } catch (e) {
    if (e instanceof UploadError && e.status === 404) return null
    throw e
  }
}

/** Read before it is sent, so that an unreadable file isn't taken for a network error. */
async function readChunk(file: File, start: number, end: number): Promise<ArrayBuffer> {
  try {
    return await file.slice(start, end).arrayBuffer()
  } catch {
    throw new Error('The file was changed or can no longer be read')
  }
}

/** Sends what `status` says is missing, then completes the upload. */
async function send<T>({
  url,
  file,
  thumbnail,
  status: { chunkSize, chunkCount, received },
  headers = {},
  retry,
  onProgress,
  signal,
}: {
  url: string
  file: File
  thumbnail: Blob | null
  status: UploadStatus
  headers?: Record<string, string>
  retry: Retry
  onProgress: (fraction: number) => void
  signal?: AbortSignal
}): Promise<T> {
  if (thumbnail) {
    await retry(() =>
      api(`${url}/thumbnail`, {
        method: 'PUT',
        headers: { 'Content-Type': thumbnail.type, ...headers },
        body: thumbnail,
        signal,
      }),
    )
  }

  const arrived = new Set(received)
  const missing = Array.from({ length: chunkCount }, (_, i) => i).filter((i) => !arrived.has(i))
  let done = arrived.size
  let failed = false
  onProgress(done / chunkCount)
  const worker = async () => {
    // Once a chunk has failed for good, the other workers needn't send the rest.
    for (let index = missing.shift(); index !== undefined && !failed; index = missing.shift()) {
      try {
        const body = await readChunk(file, index * chunkSize, Math.min(file.size, (index + 1) * chunkSize))
        await retry(() =>
          api(`${url}/chunks/${index}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/octet-stream', ...headers },
            body,
            signal,
          }),
        )
      } catch (e) {
        failed = true
        throw e
      }
      onProgress(++done / chunkCount)
    }
  }
  await Promise.all(Array.from({ length: Math.min(PARALLEL_CHUNKS, missing.length) }, worker))

  return retry(() => api<T>(`${url}/complete`, { method: 'POST', headers, signal }))
}
