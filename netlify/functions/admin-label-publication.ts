import type { Config, Context } from '@netlify/functions'
import { checkOrigin, error, requireAdmin } from '../lib/http'
import { deletePublication, putPublication } from '../lib/label-api'
import { isLabelId, isPublicationKind } from '../lib/labels'
import { isOwnerId } from '../lib/storage'

// Admins can switch anyone's feed or album off (PUT { enabled }) or delete it.
export default async (req: Request, context: Context) => {
  const forbidden = checkOrigin(req)
  if (forbidden) return forbidden
  const user = await requireAdmin()
  if (user instanceof Response) return user

  const { owner, id, kind } = context.params
  if (!isOwnerId(owner) || !isLabelId(id) || !isPublicationKind(kind)) return error(404, 'Not found')
  const res =
    req.method === 'DELETE' ? await deletePublication(owner, id, kind) : await putPublication(owner, id, kind, req, { asAdmin: true })
  if (res.ok) console.log(`admin ${user.id} ${req.method === 'DELETE' ? 'deleted' : 'changed'} the ${kind} of label ${owner}/${id}`)
  return res
}

export const config: Config = {
  path: '/api/admin/labels/:owner/:id/publications/:kind',
  method: ['PUT', 'DELETE'],
}
