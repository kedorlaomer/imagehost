import { admin, type User } from '@netlify/identity'
import type { MediaOwner } from '../../shared/media'
import { ANONYMOUS_OWNER } from './storage'

const USERS_PER_PAGE = 500

async function listAllUsers(): Promise<User[]> {
  const users: User[] = []
  for (let page = 1; ; page++) {
    const batch = await admin.listUsers({ page, perPage: USERS_PER_PAGE })
    users.push(...batch)
    if (batch.length < USERS_PER_PAGE) return users
  }
}

/**
 * Loads every Identity user and returns a lookup from owner id to owner. Admin views
 * stay usable if the Identity admin API is unavailable (e.g. under `netlify dev`,
 * which has no operator token); owners then show as ids.
 */
export async function loadOwners(caller: string): Promise<(ownerId: string) => MediaOwner> {
  const users = await listAllUsers().catch((e: Error) => {
    console.error(`${caller}: could not list Identity users: ${e.message}`)
    return null
  })
  const byId = new Map((users ?? []).map((u) => [u.id, u]))
  return (ownerId) => {
    if (ownerId === ANONYMOUS_OWNER) return { id: ownerId, anonymous: true }
    const owner = byId.get(ownerId)
    if (owner) return { id: ownerId, anonymous: false, email: owner.email, name: owner.name }
    // Only claim the user is deleted if the user list was actually available.
    return { id: ownerId, anonymous: false, deleted: users !== null }
  }
}
