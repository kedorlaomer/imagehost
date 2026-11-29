import { getStore } from '@netlify/blobs'
import type { MediaRecord } from '../../shared/media'

// Records are small and must be visible right after an upload completes, so the
// record store is strongly consistent. Chunks and thumbnails are immutable once
// written, so they can use the faster eventually-consistent reads.
export const recordStore = () => getStore({ name: 'media-records', consistency: 'strong' })
export const dataStore = () => getStore({ name: 'media-data' })

// Every key starts with the owner's Identity user id, which is what keeps one
// user's media invisible to everyone else.
export const recordPrefix = (userId: string) => `${userId}/`
export const recordKey = (userId: string, id: string) => `${userId}/${id}`
export const chunkKey = (userId: string, id: string, index: number) =>
  `${userId}/${id}/chunk/${String(index).padStart(5, '0')}`
export const thumbnailKey = (userId: string, id: string) => `${userId}/${id}/thumbnail`

const ID_PATTERN = /^[0-9a-z]{10}[0-9a-f]{16}$/

export function newMediaId(): string {
  // Time-ordered prefix so keys list roughly oldest-first, random suffix for uniqueness.
  const time = Date.now().toString(36).padStart(10, '0')
  const random = Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, '0')).join('')
  return time + random
}

export const isMediaId = (value: string | undefined): value is string => !!value && ID_PATTERN.test(value)

export async function getRecord(userId: string, id: string): Promise<MediaRecord | null> {
  return (await recordStore().get(recordKey(userId, id), { type: 'json' })) as MediaRecord | null
}

export async function putRecord(userId: string, record: MediaRecord): Promise<void> {
  await recordStore().setJSON(recordKey(userId, record.id), record)
}
