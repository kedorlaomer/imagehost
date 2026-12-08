import type { Config, Context } from '@netlify/functions'
import { checkOrigin, error, requireAdmin } from '../lib/http'
import { removeLabel } from '../lib/label-api'
import { isLabelId } from '../lib/labels'
import { isOwnerId } from '../lib/storage'

export default async (req: Request, context: Context) => {
  const forbidden = checkOrigin(req)
  if (forbidden) return forbidden
  const user = await requireAdmin()
  if (user instanceof Response) return user

  const { owner, id } = context.params
  if (!isOwnerId(owner) || !isLabelId(id)) return error(404, 'Not found')
  const res = await removeLabel(owner, id)
  if (res.ok) console.log(`admin ${user.id} deleted label ${owner}/${id}`)
  return res
}

export const config: Config = {
  path: '/api/admin/labels/:owner/:id',
  method: 'DELETE',
}
