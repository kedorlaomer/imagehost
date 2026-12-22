import type { Config } from '@netlify/functions'
import { checkOrigin, requireAdmin } from '../lib/http'
import { changeLabelItemsAnywhere } from '../lib/label-api'

// Puts media on, or takes it off, labels of any user, in one request:
// { media: [{ owner, id }], add: [{ owner, id }], remove: [{ owner, id }] }.
// This is what the All media tab does; the per-owner route above it covers one user's
// labels with that user's own media.
export default async (req: Request) => {
  const forbidden = checkOrigin(req)
  if (forbidden) return forbidden
  const user = await requireAdmin()
  if (user instanceof Response) return user

  const res = await changeLabelItemsAnywhere(req)
  if (res.ok) console.log(`admin ${user.id} changed labels across users`)
  return res
}

export const config: Config = {
  path: '/api/admin/label-items',
  method: 'POST',
}
