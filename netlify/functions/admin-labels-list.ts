import type { Config } from '@netlify/functions'
import type { AdminLabel } from '../../shared/labels'
import { json, requireAdmin } from '../lib/http'
import { listLabels, liveItems, mediaLiveness } from '../lib/labels'
import { loadOwners } from '../lib/owners'

export default async () => {
  const user = await requireAdmin()
  if (user instanceof Response) return user

  const [labels, ownerOf] = await Promise.all([listLabels(), loadOwners('admin-labels-list')])
  // Tokens are included so that admins can open token feeds and albums from the overview.
  // A label may name media of more than one uploader, so every uploader it names is asked.
  const exists = await mediaLiveness(labels)
  const result: AdminLabel[] = labels.map(({ ownerId, label }) => ({
    id: label.id,
    name: label.name,
    description: label.description,
    createdAt: label.createdAt,
    itemCount: liveItems(label, ownerId, exists).length,
    owner: ownerOf(ownerId),
    feed: label.feed,
    album: label.album,
  }))
  return json({ labels: result })
}

export const config: Config = {
  path: '/api/admin/labels',
  method: 'GET',
}
