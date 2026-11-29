import { admin, type User } from '@netlify/identity'
import type { Config } from '@netlify/functions'
import type { AdminMediaRecord, MediaOwner } from '../../shared/media'
import { json, requireAdmin } from '../lib/http'
import { ANONYMOUS_OWNER, listReadyRecords } from '../lib/storage'

const USERS_PER_PAGE = 500

async function listAllUsers(): Promise<User[]> {
  const users: User[] = []
  for (let page = 1; ; page++) {
    const batch = await admin.listUsers({ page, perPage: USERS_PER_PAGE })
    users.push(...batch)
    if (batch.length < USERS_PER_PAGE) return users
  }
}

export default async () => {
  const user = await requireAdmin()
  if (user instanceof Response) return user

  // The gallery stays usable if the Identity admin API is unavailable (e.g. under
  // `netlify dev`, which has no operator token); owners then show as ids.
  const [records, users] = await Promise.all([
    listReadyRecords(),
    listAllUsers().catch((e: Error) => {
      console.error(`admin-media-list: could not list Identity users: ${e.message}`)
      return null
    }),
  ])
  const byId = new Map((users ?? []).map((u) => [u.id, u]))

  const ownerOf = (ownerId: string): MediaOwner => {
    if (ownerId === ANONYMOUS_OWNER) return { id: ownerId, anonymous: true }
    const owner = byId.get(ownerId)
    if (owner) return { id: ownerId, anonymous: false, email: owner.email, name: owner.name }
    // Only claim the user is deleted if the user list was actually available.
    return { id: ownerId, anonymous: false, deleted: users !== null }
  }

  const items: AdminMediaRecord[] = records.map(({ ownerId, record }) => ({ ...record, owner: ownerOf(ownerId) }))
  return json({ items })
}

export const config: Config = {
  path: '/api/admin/media',
  method: 'GET',
}
