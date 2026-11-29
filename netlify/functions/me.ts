import type { Config } from '@netlify/functions'
import type { Me } from '../../shared/media'
import { isAdmin, json, requireUser } from '../lib/http'

// The browser could read roles from its own token, but the server's view is the one
// that decides access, so the UI asks it instead.
export default async () => {
  const user = await requireUser()
  if (user instanceof Response) return user
  const me: Me = { id: user.id, email: user.email, isAdmin: isAdmin(user) }
  return json(me)
}

export const config: Config = {
  path: '/api/me',
  method: 'GET',
}
