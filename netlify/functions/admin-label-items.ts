import type { Config, Context } from '@netlify/functions'
import { checkOrigin, error, requireAdmin } from '../lib/http'
import { changeLabelItems } from '../lib/label-api'
import { isLabelId } from '../lib/labels'
import { ANONYMOUS_OWNER, isOwnerId } from '../lib/storage'

// Admins label anyone's media: { add, remove } on a label of the media's owner.
export default async (req: Request, context: Context) => {
  const forbidden = checkOrigin(req)
  if (forbidden) return forbidden
  const user = await requireAdmin()
  if (user instanceof Response) return user

  const { owner, id } = context.params
  if (!isOwnerId(owner) || owner === ANONYMOUS_OWNER || !isLabelId(id)) return error(404, 'Not found')
  const res = await changeLabelItems(owner, id, req, { asAdmin: true })
  if (res.ok) console.log(`admin ${user.id} changed the items of label ${owner}/${id}`)
  return res
}

export const config: Config = {
  path: '/api/admin/labels/:owner/:id/items',
  method: 'POST',
}
