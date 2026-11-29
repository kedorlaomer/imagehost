import { getStore } from '@netlify/blobs'
import type { MediaRecord } from '../../shared/media'

// Records are small and must be visible right after an upload completes, so the
// record store is strongly consistent. Chunks and thumbnails are immutable once
// written, so they can use the faster eventually-consistent reads.
export const recordStore = () => getStore({ name: 'media-records', consistency: 'strong' })
export const dataStore = () => getStore({ name: 'media-data' })

// Every key starts with the owner's Identity user id, which is what keeps one
// user's media invisible to everyone else.
//
// Anonymous uploads are filed under this owner instead. Identity user ids are UUIDs,
// so it can never collide with a real user, and no signed-in request ever reads it.
export const ANONYMOUS_OWNER = 'anonymous'
export const recordPrefix = (userId: string) => `${userId}/`
export const recordKey = (userId: string, id: string) => `${userId}/${id}`
/** Every data blob (chunks and thumbnail) of one media item lives under this prefix. */
export const dataPrefix = (userId: string, id: string) => `${userId}/${id}/`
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

export async function getRecordWithEtag(userId: string, id: string): Promise<{ record: MediaRecord; etag: string } | null> {
  const result = await recordStore().getWithMetadata(recordKey(userId, id), { type: 'json' })
  if (!result?.etag) return null
  return { record: result.data as MediaRecord, etag: result.etag }
}

export async function putRecord(userId: string, record: MediaRecord): Promise<void> {
  await recordStore().setJSON(recordKey(userId, record.id), record)
}

/**
 * Writes the record only if it is unchanged since it was read with `etag`. Returns false
 * if it was modified or deleted in the meantime, e.g. the user deleted a finishing upload.
 */
export async function replaceRecord(userId: string, record: MediaRecord, etag: string): Promise<boolean> {
  const { modified } = await recordStore().setJSON(recordKey(userId, record.id), record, { onlyIfMatch: etag })
  return modified
}

const DELETE_CONCURRENCY = 16

/** Deletes all chunks and the thumbnail of a media item. Returns how many blobs were removed. */
export async function deleteMediaData(userId: string, id: string): Promise<number> {
  const store = dataStore()
  const { blobs } = await store.list({ prefix: dataPrefix(userId, id) })
  for (let i = 0; i < blobs.length; i += DELETE_CONCURRENCY) {
    await Promise.all(blobs.slice(i, i + DELETE_CONCURRENCY).map((b) => store.delete(b.key)))
  }
  return blobs.length
}

/**
 * Deletes a media item for good. The record goes first: from then on the item is gone
 * for the user, and if deleting the data fails midway, the daily cleanup removes the rest.
 */
export async function deleteMedia(userId: string, id: string): Promise<void> {
  await recordStore().delete(recordKey(userId, id))
  await deleteMediaData(userId, id)
}
