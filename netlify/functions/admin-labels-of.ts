import type { Config, Context } from '@netlify/functions'
import { checkOrigin, error, requireAdmin } from '../lib/http'
import { createLabel, listOwnLabels } from '../lib/label-api'
import { ANONYMOUS_OWNER, isOwnerId } from '../lib/storage'

// Admins list and create labels of any user, to label that user's media for them.
// Anonymous uploads have no owner who could use a label, so they get none.
export default async (req: Request, context: Context) => {
  if (req.method === 'POST') {
    const forbidden = checkOrigin(req)
    if (forbidden) return forbidden
  }
  const user = await requireAdmin()
  if (user instanceof Response) return user

  const { owner } = context.params
  if (!isOwnerId(owner) || owner === ANONYMOUS_OWNER) return error(404, 'Not found')
  if (req.method !== 'POST') return listOwnLabels(owner, { asAdmin: true })
  const res = await createLabel(owner, req, { asAdmin: true })
  if (res.ok) console.log(`admin ${user.id} created a label for ${owner}`)
  return res
}

export const config: Config = {
  path: '/api/admin/labels/:owner',
  method: ['GET', 'POST'],
}
