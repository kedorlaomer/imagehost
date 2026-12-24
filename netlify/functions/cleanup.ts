import type { Config } from '@netlify/functions'
import { UNFINISHED_UPLOAD_MS, type MediaRecord } from '../../shared/media'
import {
  itemOwner,
  labelStore,
  publicationStore,
  updateLabel,
  type PublicationIndexEntry,
  type StoredLabel,
  type StoredLabelItem,
} from '../lib/labels'
import { dataStore, deleteMedia, deleteMediaData, recordStore } from '../lib/storage'

// Uploads that haven't completed after this long are treated as abandoned. Anonymous ones
// go sooner, since only signed-in uploads can be resumed.
const STALE_ANONYMOUS_UPLOAD_MS = 24 * 60 * 60 * 1000
const staleAfter = (record: MediaRecord) => (record.uploadTokenHash ? STALE_ANONYMOUS_UPLOAD_MS : UNFINISHED_UPLOAD_MS)
// Data younger than this is left alone even without a record, so an upload whose
// record was just created (or a delete in progress) is never raced.
const ORPHAN_GRACE_MS = 60 * 60 * 1000
// Scheduled functions may run for 30 s; stop starting new work well before that.
// Whatever is left over is picked up by the next run.
const TIME_BUDGET_MS = 20_000

// Data keys are `${userId}/${mediaId}/...`; the media id starts with a base-36 timestamp.
const DATA_KEY = /^([^/]+)\/([0-9a-z]{10})([0-9a-f]{16})\//

export default async () => {
  const started = Date.now()
  const outOfTime = () => Date.now() - started > TIME_BUDGET_MS
  const records = recordStore()

  // 1. Abandoned uploads: the record exists but never reached `ready`.
  let abandoned = 0
  const live = new Set<string>()
  for await (const page of records.list({ paginate: true })) {
    for (const { key } of page.blobs) {
      live.add(key)
      if (outOfTime()) continue
      const record = (await records.get(key, { type: 'json' })) as MediaRecord | null
      if (record?.status === 'uploading' && started - Date.parse(record.createdAt) > staleAfter(record)) {
        const userId = key.slice(0, key.indexOf('/'))
        await deleteMedia(userId, record.id)
        live.delete(key)
        abandoned++
      }
    }
  }

  // 2. Orphaned data: chunks or thumbnails whose record is gone, e.g. a delete that
  // failed halfway. Collected per item first, so each item is deleted only once.
  const orphans = new Map<string, { userId: string; id: string }>()
  for await (const page of dataStore().list({ paginate: true })) {
    for (const { key } of page.blobs) {
      const match = DATA_KEY.exec(key)
      if (!match) continue
      const [, userId, time, random] = match
      const id = time + random
      const createdAt = parseInt(time, 36)
      if (!live.has(`${userId}/${id}`) && started - createdAt > ORPHAN_GRACE_MS) orphans.set(`${userId}/${id}`, { userId, id })
    }
  }
  let orphanBlobs = 0
  for (const { userId, id } of orphans.values()) {
    if (outOfTime()) break
    orphanBlobs += await deleteMediaData(userId, id)
  }

  // 3. Labels: deleting media leaves its label entries behind (every read filters them
  // out), so take them off for good here. Step 1 always lists every record, so `live`
  // is complete as of its start; items labelled since then are left for the next run.
  const isDead = (userId: string, item: StoredLabelItem) =>
    !live.has(`${itemOwner(userId, item)}/${item.mediaId}`) && Date.parse(item.addedAt) < started
  let prunedItems = 0
  const publications = new Map<string, string>()
  for await (const page of labelStore().list({ paginate: true })) {
    for (const { key } of page.blobs) {
      if (outOfTime()) continue
      const userId = key.slice(0, key.indexOf('/'))
      const label = (await labelStore().get(key, { type: 'json' })) as StoredLabel | null
      if (!label) continue
      for (const p of [label.feed, label.album]) if (p) publications.set(p.id, key)
      const dead = label.items.filter((item) => isDead(userId, item)).length
      if (dead === 0) continue
      // Recomputed inside the update, in case the label changed since it was read.
      await updateLabel(userId, label.id, (current) => ({
        ...current,
        items: current.items.filter((item) => !isDead(userId, item)),
      }))
      prunedItems += dead
    }
  }

  // 4. Publication index entries whose label no longer names them, e.g. a label delete
  // that failed halfway. Only judged if step 3 saw every label, and entries younger
  // than the grace period are left alone so a publication being created is not raced.
  let orphanPublications = 0
  if (!outOfTime()) {
    for await (const page of publicationStore().list({ paginate: true })) {
      for (const { key } of page.blobs) {
        if (outOfTime() || publications.has(key)) continue
        const entry = (await publicationStore().get(key, { type: 'json' })) as PublicationIndexEntry | null
        if (entry && started - Date.parse(entry.createdAt) > ORPHAN_GRACE_MS) {
          await publicationStore().delete(key)
          orphanPublications++
        }
      }
    }
  }

  console.log(
    `cleanup: ${abandoned} abandoned upload(s), ${orphanBlobs} orphaned blob(s) in ${orphans.size} item(s), ` +
      `${prunedItems} deleted item(s) taken off labels, ${orphanPublications} orphaned publication(s), ${Date.now() - started} ms` +
      (outOfTime() ? ' (time budget reached, continuing next run)' : ''),
  )
}

export const config: Config = {
  schedule: '@daily',
}
