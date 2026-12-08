import type { Config } from '@netlify/functions'
import type { AdminLabel } from '../../shared/labels'
import { json, requireAdmin } from '../lib/http'
import { existingMediaIds, listLabels, liveItems } from '../lib/labels'
import { loadOwners } from '../lib/owners'

export default async () => {
  const user = await requireAdmin()
  if (user instanceof Response) return user

  const [labels, ownerOf] = await Promise.all([listLabels(), loadOwners('admin-labels-list')])
  const existing = new Map<string, Set<string>>()
  for (const ownerId of new Set(labels.map((l) => l.ownerId))) existing.set(ownerId, await existingMediaIds(ownerId))

  // Admins manage labels but never get their access tokens.
  const result: AdminLabel[] = labels.map(({ ownerId, label }) => ({
    id: label.id,
    name: label.name,
    description: label.description,
    createdAt: label.createdAt,
    itemCount: liveItems(label, existing.get(ownerId)!).length,
    owner: ownerOf(ownerId),
    feed: label.feed && (({ token: _, ...rest }) => rest)(label.feed),
    album: label.album && (({ token: _, ...rest }) => rest)(label.album),
  }))
  return json({ labels: result })
}

export const config: Config = {
  path: '/api/admin/labels',
  method: 'GET',
}
