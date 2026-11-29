import type { Config } from '@netlify/functions'
import type { MediaRecord } from '../../shared/media'
import { json, requireUser } from '../lib/http'
import { recordPrefix, recordStore } from '../lib/storage'

const READ_CONCURRENCY = 16

export default async () => {
  const user = await requireUser()
  if (user instanceof Response) return user

  const store = recordStore()
  const { blobs } = await store.list({ prefix: recordPrefix(user.id) })

  // Blobs has no batch read, so fetch the records with bounded parallelism.
  const records: MediaRecord[] = []
  for (let i = 0; i < blobs.length; i += READ_CONCURRENCY) {
    const batch = await Promise.all(
      blobs.slice(i, i + READ_CONCURRENCY).map((b) => store.get(b.key, { type: 'json' }) as Promise<MediaRecord | null>),
    )
    for (const record of batch) if (record?.status === 'ready') records.push(record)
  }
  records.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  return json({ items: records })
}

export const config: Config = {
  path: '/api/media',
  method: 'GET',
}
