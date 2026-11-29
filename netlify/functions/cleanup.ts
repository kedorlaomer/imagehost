import type { Config } from '@netlify/functions'
import type { MediaRecord } from '../../shared/media'
import { dataStore, deleteMedia, deleteMediaData, recordStore } from '../lib/storage'

// Uploads that haven't completed after this long are treated as abandoned.
const STALE_UPLOAD_MS = 24 * 60 * 60 * 1000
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
      if (record?.status === 'uploading' && started - Date.parse(record.createdAt) > STALE_UPLOAD_MS) {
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

  console.log(
    `cleanup: ${abandoned} abandoned upload(s), ${orphanBlobs} orphaned blob(s) in ${orphans.size} item(s), ${Date.now() - started} ms` +
      (outOfTime() ? ' (time budget reached, continuing next run)' : ''),
  )
}

export const config: Config = {
  schedule: '@daily',
}
