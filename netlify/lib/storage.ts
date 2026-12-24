import { getStore, type Store } from '@netlify/blobs'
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
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function newMediaId(): string {
  // Time-ordered prefix so keys list roughly oldest-first, random suffix for uniqueness.
  const time = Date.now().toString(36).padStart(10, '0')
  const random = Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, '0')).join('')
  return time + random
}

export const isMediaId = (value: string | undefined): value is string => !!value && ID_PATTERN.test(value)

/** Owner ids are Identity user ids (UUIDs) or the anonymous owner. */
export const isOwnerId = (value: string | undefined): value is string =>
  value === ANONYMOUS_OWNER || (!!value && UUID_PATTERN.test(value))

const READ_CONCURRENCY = 16

/** Reads every record under `prefix` (all owners if omitted), keeping only finished uploads. */
export async function listReadyRecords(prefix?: string): Promise<{ ownerId: string; record: MediaRecord }[]> {
  const store = recordStore()
  const { blobs } = await store.list({ prefix })
  // Blobs has no batch read, so fetch the records with bounded parallelism.
  const result: { ownerId: string; record: MediaRecord }[] = []
  for (let i = 0; i < blobs.length; i += READ_CONCURRENCY) {
    const batch = blobs.slice(i, i + READ_CONCURRENCY)
    const records = await Promise.all(batch.map((b) => store.get(b.key, { type: 'json' }) as Promise<MediaRecord | null>))
    records.forEach((record, j) => {
      if (record?.status !== 'ready') return
      const { uploadTokenHash: _, ...visible } = record
      result.push({ ownerId: batch[j].key.slice(0, batch[j].key.indexOf('/')), record: visible })
    })
  }
  result.sort((a, b) => b.record.createdAt.localeCompare(a.record.createdAt))
  return result
}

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
 * Writes `value` only if the blob is still the one read with `etag`. Returns false if it was
 * changed or deleted meanwhile. A deleted blob is answered with 404, which the Blobs client
 * throws rather than reporting that nothing was modified.
 */
export async function writeIfUnchanged(store: Store, key: string, value: unknown, etag: string): Promise<boolean> {
  try {
    return (await store.setJSON(key, value, { onlyIfMatch: etag })).modified
  } catch (e) {
    if ((e as { status?: number }).status === 404) return false
    throw e
  }
}

/**
 * Writes the record only if it is unchanged since it was read with `etag`. Returns false
 * if it was modified or deleted in the meantime, e.g. the user deleted a finishing upload.
 */
export async function replaceRecord(userId: string, record: MediaRecord, etag: string): Promise<boolean> {
  return writeIfUnchanged(recordStore(), recordKey(userId, record.id), record, etag)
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
