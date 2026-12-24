// Shared between the browser and Netlify Functions.

// Function request bodies are capped at 6 MB and binary bodies are base64-encoded
// on the way in (~33% overhead), so 4 MiB raw is the largest safe chunk.
export const CHUNK_SIZE = 4 * 1024 * 1024

// <img> never sends Range requests, so an image is always served in one streamed
// response (limit 20 MB). Videos are served in ranges and can be much larger.
export const MAX_IMAGE_BYTES = 16 * 1024 * 1024
export const MAX_VIDEO_BYTES = 1024 * 1024 * 1024
export const MAX_THUMBNAIL_BYTES = 512 * 1024

/** An unfinished upload can be resumed for this long after it was started, then it is deleted. */
export const UNFINISHED_UPLOAD_MS = 7 * 24 * 60 * 60 * 1000

export const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/avif'] as const
export const VIDEO_TYPES = ['video/mp4', 'video/webm', 'video/quicktime'] as const

export type MediaKind = 'image' | 'video'

export interface MediaRecord {
  id: string
  name: string
  type: string
  kind: MediaKind
  size: number
  chunkCount: number
  status: 'uploading' | 'ready'
  createdAt: string
  completedAt?: string
  hasThumbnail: boolean
  width?: number
  height?: number
  /** Seconds, videos only. */
  duration?: number
  /**
   * Server-only. SHA-256 of the secret that authorizes the remaining steps of an
   * anonymous upload; removed once the upload completes.
   */
  uploadTokenHash?: string
}

export interface MediaOwner {
  /** Identity user id, or `anonymous` for uploads made without an account. */
  id: string
  anonymous: boolean
  email?: string
  name?: string
  /** The Identity user no longer exists. */
  deleted?: boolean
}

/** What admins see: any user's media, with who uploaded it. */
export type AdminMediaRecord = MediaRecord & { owner: MediaOwner }

export interface Me {
  id: string
  email?: string
  isAdmin: boolean
}

export function ownerLabel(owner: MediaOwner): string {
  if (owner.anonymous) return 'Anonymous'
  const who = owner.email ?? owner.name ?? owner.id
  return owner.deleted ? `${who} (deleted user)` : who
}

/** How far an unfinished upload got, for the browser to send only the rest. */
export interface UploadStatus {
  chunkSize: number
  chunkCount: number
  /** Indices of the chunks that have arrived. */
  received: number[]
  hasThumbnail: boolean
}

export interface CreateUploadRequest {
  name: string
  type: string
  size: number
  width?: number
  height?: number
  duration?: number
}

export function kindOf(type: string): MediaKind | null {
  if ((IMAGE_TYPES as readonly string[]).includes(type)) return 'image'
  if ((VIDEO_TYPES as readonly string[]).includes(type)) return 'video'
  return null
}

export function maxBytesFor(kind: MediaKind): number {
  return kind === 'image' ? MAX_IMAGE_BYTES : MAX_VIDEO_BYTES
}

/** The size limit of a kind, in words. */
export function maxSizeLabel(kind: MediaKind): string {
  const mb = maxBytesFor(kind) / 1024 / 1024
  return mb < 1024 ? `${mb} MB` : `${mb / 1024} GB`
}

export function chunkCountFor(size: number): number {
  return Math.max(1, Math.ceil(size / CHUNK_SIZE))
}

/** How big a file is, the way a gallery tile or an album caption shows it. */
export function formatBytes(bytes: number): string {
  // Rounded first, so that nothing is shown as 1024 of a unit.
  const kb = Math.max(1, Math.round(bytes / 1024))
  if (kb < 1024) return `${kb} KB`
  const mb = (bytes / 1024 / 1024).toFixed(1)
  if (Number(mb) < 1024) return `${mb} MB`
  return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`
}
