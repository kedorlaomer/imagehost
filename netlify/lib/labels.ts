import { getStore } from '@netlify/blobs'
import type { Label, LabelItem, MediaRef, PublicationKind, Publication, PublicAlbumItem } from '../../shared/labels'
import type { MediaRecord } from '../../shared/media'
import { randomHex, sameSecret } from './crypto'
import { error } from './http'
import { isMediaId, recordKey, recordPrefix, recordStore } from './storage'

// A label is one JSON blob under its owner's id, like media records, so listing a
// user's labels is a prefix list. Labels change often and must read back at once
// after a change, hence strong consistency.
export const labelStore = () => getStore({ name: 'labels', consistency: 'strong' })
// Maps a publication id (the random part of a feed or album URL) back to its label.
export const publicationStore = () => getStore({ name: 'label-publications', consistency: 'strong' })

export const labelPrefix = (userId: string) => `${userId}/`
export const labelKey = (userId: string, id: string) => `${userId}/${id}`
/** How a labelled item names its media: by uploader as well as id, since it need not be the label's. */
export const mediaKey = (ownerId: string, mediaId: string) => `${ownerId}/${mediaId}`

const LABEL_ID_PATTERN = /^[0-9a-f]{16}$/
const PUBLICATION_ID_PATTERN = /^[0-9a-f]{32}$/
export const newLabelId = () => randomHex(8)
export const newPublicationId = () => randomHex(16)
export const newAccessToken = () => randomHex(24)
export const isLabelId = (value: string | undefined): value is string => !!value && LABEL_ID_PATTERN.test(value)
export const isPublicationId = (value: string | undefined): value is string => !!value && PUBLICATION_ID_PATTERN.test(value)
export const isPublicationKind = (value: string | undefined): value is PublicationKind => value === 'feed' || value === 'album'

/**
 * What a feed or album needs to know about a labelled item. Media records never change
 * once ready, so a copy taken when the item is labelled stays accurate, and publishing
 * a label costs one read instead of one per item.
 */
export type MediaSnapshot = Omit<PublicAlbumItem, 'id' | 'addedAt'>

export interface StoredLabelItem extends LabelItem {
  media: MediaSnapshot
  /**
   * The uploader of the media, when it isn't the label's own owner. Only an admin puts
   * another user's media on a label, so the great many items have no owner named here.
   */
  ownerId?: string
}

export interface StoredLabel extends Omit<Label, 'items'> {
  items: StoredLabelItem[]
}

export interface PublicationIndexEntry {
  ownerId: string
  labelId: string
  kind: PublicationKind
  createdAt: string
}

export function snapshotOf(record: MediaRecord): MediaSnapshot {
  const { name, kind, type, size, hasThumbnail, width, height, duration } = record
  return { name, kind, type, size, hasThumbnail, width, height, duration }
}

/**
 * The owner's view of a label: the snapshots are an implementation detail, and so is
 * the uploader of media that is the owner's own.
 */
export function toClientLabel(label: StoredLabel): Label {
  return { ...label, items: label.items.map(({ mediaId, addedAt, ownerId }) => ({ mediaId, addedAt, owner: ownerId })) }
}

export function toAlbumItem({ mediaId, addedAt, media }: StoredLabelItem): PublicAlbumItem {
  return { ...media, id: mediaId, addedAt }
}

export async function getLabel(userId: string, id: string): Promise<StoredLabel | null> {
  return (await labelStore().get(labelKey(userId, id), { type: 'json' })) as StoredLabel | null
}

const READ_CONCURRENCY = 16

/** Reads every label under `prefix` (all owners if omitted), sorted by name. */
export async function listLabels(prefix?: string): Promise<{ ownerId: string; label: StoredLabel }[]> {
  const store = labelStore()
  const { blobs } = await store.list({ prefix })
  const result: { ownerId: string; label: StoredLabel }[] = []
  for (let i = 0; i < blobs.length; i += READ_CONCURRENCY) {
    const batch = blobs.slice(i, i + READ_CONCURRENCY)
    const labels = await Promise.all(batch.map((b) => store.get(b.key, { type: 'json' }) as Promise<StoredLabel | null>))
    labels.forEach((label, j) => {
      if (label) result.push({ ownerId: batch[j].key.slice(0, batch[j].key.indexOf('/')), label })
    })
  }
  result.sort((a, b) => a.label.name.localeCompare(b.label.name))
  return result
}

export async function countLabels(userId: string): Promise<number> {
  return (await labelStore().list({ prefix: labelPrefix(userId) })).blobs.length
}

export async function putNewLabel(userId: string, label: StoredLabel): Promise<boolean> {
  const { modified } = await labelStore().setJSON(labelKey(userId, label.id), label, { onlyIfNew: true })
  return modified
}

const UPDATE_ATTEMPTS = 5

/**
 * Applies `change` to the stored label and writes it back only if nobody else changed
 * it in between, retrying on conflict. `change` may return a Response to abort.
 * Returns null if the label does not exist.
 */
export async function updateLabel(
  userId: string,
  id: string,
  change: (label: StoredLabel) => StoredLabel | Response,
): Promise<StoredLabel | Response | null> {
  const store = labelStore()
  for (let attempt = 0; attempt < UPDATE_ATTEMPTS; attempt++) {
    const current = await store.getWithMetadata(labelKey(userId, id), { type: 'json' })
    if (!current?.etag) return null
    const next = change(current.data as StoredLabel)
    if (next instanceof Response) return next
    const { modified } = await store.setJSON(labelKey(userId, id), next, { onlyIfMatch: current.etag })
    if (modified) return next
  }
  return error(409, 'The label was changed elsewhere at the same time. Please try again.')
}

/**
 * Deletes a label and takes its feed and album offline. The label goes first, so the
 * publications stop resolving at once; a leftover index entry is removed by cleanup.
 */
export async function deleteLabel(userId: string, id: string): Promise<boolean> {
  const label = await getLabel(userId, id)
  if (!label) return false
  await labelStore().delete(labelKey(userId, id))
  await Promise.all([label.feed, label.album].filter((p) => !!p).map((p) => publicationStore().delete(p.id)))
  return true
}

/** Ids of every media item the user still has. Lists keys only, so it is one cheap call. */
export async function existingMediaIds(userId: string): Promise<Set<string>> {
  const { blobs } = await recordStore().list({ prefix: recordPrefix(userId) })
  return new Set(blobs.map((b) => b.key.slice(b.key.indexOf('/') + 1)))
}

/**
 * Says whether labelled media still exists. A label can name media of more than one
 * uploader (an admin can put anybody's media on any label), and another user's media is
 * not under this user's prefix, so the question is asked of every uploader at once.
 */
export async function mediaLiveness(labels: { ownerId: string; label: StoredLabel }[]): Promise<(ownerId: string, mediaId: string) => boolean> {
  const owners = new Set(labels.map(({ ownerId }) => ownerId))
  for (const { label } of labels) for (const item of label.items) if (item.ownerId) owners.add(item.ownerId)
  const existing = new Map<string, Set<string>>()
  await Promise.all([...owners].map(async (owner) => existing.set(owner, await existingMediaIds(owner))))
  return (ownerId, mediaId) => existing.get(ownerId)?.has(mediaId) ?? false
}

export interface ResolvedPublication {
  ownerId: string
  label: StoredLabel
  kind: PublicationKind
  publication: Publication
}

/**
 * Finds the enabled publication with this id and checks the access token. Every way
 * this can fail looks the same to the caller (null, answered with 404), so a request
 * reveals nothing about whether a publication exists or what is wrong with it.
 */
export async function resolvePublication(
  publicationId: string | undefined,
  token: string | null,
  kind?: PublicationKind,
): Promise<ResolvedPublication | null> {
  if (!isPublicationId(publicationId)) return null
  const entry = (await publicationStore().get(publicationId, { type: 'json' })) as PublicationIndexEntry | null
  if (!entry || (kind && entry.kind !== kind)) return null
  const label = await getLabel(entry.ownerId, entry.labelId)
  const publication = label?.[entry.kind]
  if (!label || !publication || publication.id !== publicationId || !publication.enabled) return null
  if (publication.access === 'token' && !(token && publication.token && (await sameSecret(token, publication.token)))) return null
  return { ownerId: entry.ownerId, label, kind: entry.kind, publication }
}

/** The uploader of a labelled item: the label's own owner unless another one is named. */
export const itemOwner = (ownerId: string, item: { ownerId?: string }) => item.ownerId ?? ownerId

/**
 * The label's items whose media still exists, newest-labelled first. Deleting media
 * doesn't touch its labels (a bulk delete would make every label a write hotspot);
 * dead items are filtered out here on every read and pruned for good by cleanup.
 */
export function liveItems(
  label: StoredLabel,
  ownerId: string,
  exists: (ownerId: string, mediaId: string) => boolean,
): StoredLabelItem[] {
  return label.items.filter((item) => exists(itemOwner(ownerId, item), item.mediaId))
}

/** Trims a free-text field and checks its length, or returns a 400 response. */
export function cleanText(value: unknown, field: string, max: number, { required = false } = {}): string | undefined | Response {
  if (value === undefined && !required) return undefined
  if (value !== undefined && typeof value !== 'string') return error(400, `Invalid ${field}`)
  const text = (value ?? '').trim()
  if (required && !text) return error(400, `Missing ${field}`)
  if (text.length > max) return error(400, `The ${field} may be at most ${max} characters`)
  return text
}

/** Validates a list of media ids from a request body, or returns a 400 response. */
export function cleanMediaIds(value: unknown, max: number): string[] | Response {
  if (value === undefined) return []
  if (!Array.isArray(value) || !value.every(isMediaId)) return error(400, 'Invalid media ids')
  if (value.length > max) return error(400, `At most ${max} items per request`)
  return [...new Set(value)]
}

export function isNameTaken(labels: { label: StoredLabel }[], name: string, exceptId?: string): boolean {
  const wanted = name.toLocaleLowerCase()
  return labels.some(({ label }) => label.id !== exceptId && label.name.toLocaleLowerCase() === wanted)
}

const SNAPSHOT_CONCURRENCY = 16

/**
 * Reads the media records for `refs` and returns snapshots of those that exist and
 * finished uploading, by `${owner}/${id}`. Anything else is left out: an id that isn't
 * under the named owner simply isn't found.
 */
export async function readSnapshots(refs: MediaRef[]): Promise<Map<string, MediaSnapshot>> {
  const store = recordStore()
  const result = new Map<string, MediaSnapshot>()
  for (let i = 0; i < refs.length; i += SNAPSHOT_CONCURRENCY) {
    const batch = refs.slice(i, i + SNAPSHOT_CONCURRENCY)
    const records = await Promise.all(
      batch.map((ref) => store.get(recordKey(ref.owner, ref.id), { type: 'json' }) as Promise<MediaRecord | null>),
    )
    records.forEach((record, j) => {
      if (record?.status === 'ready') result.set(mediaKey(batch[j].owner, batch[j].id), snapshotOf(record))
    })
  }
  return result
}

/**
 * Adds items at the front (newest first); items already on the label keep their place.
 * Media of the label's own owner is stored without an owner, so the great many items
 * stay as small as they were; anybody else's media names its uploader.
 */
export function addItems(label: StoredLabel, ownerId: string, snapshots: Map<string, MediaSnapshot>, refs: MediaRef[]): StoredLabel {
  const present = new Set(label.items.map((item) => mediaKey(itemOwner(ownerId, item), item.mediaId)))
  const addedAt = new Date().toISOString()
  const added: StoredLabelItem[] = []
  for (const ref of refs) {
    const key = mediaKey(ref.owner, ref.id)
    const media = snapshots.get(key)
    if (!media || present.has(key)) continue
    present.add(key)
    added.push({ mediaId: ref.id, addedAt, media, ownerId: ref.owner === ownerId ? undefined : ref.owner })
  }
  return { ...label, items: [...added, ...label.items] }
}
