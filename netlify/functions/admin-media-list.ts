import type { Config } from '@netlify/functions'
import type { AdminMediaRecord } from '../../shared/media'
import { json, requireAdmin } from '../lib/http'
import { loadOwners } from '../lib/owners'
import { listReadyRecords } from '../lib/storage'

export default async () => {
  const user = await requireAdmin()
  if (user instanceof Response) return user

  const [records, ownerOf] = await Promise.all([listReadyRecords(), loadOwners('admin-media-list')])
  const items: AdminMediaRecord[] = records.map(({ ownerId, record }) => ({ ...record, owner: ownerOf(ownerId) }))
  return json({ items })
}

export const config: Config = {
  path: '/api/admin/media',
  method: 'GET',
}
