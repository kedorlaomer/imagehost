import type { Config, Context } from '@netlify/functions'
import { checkOrigin, error, requireUser } from '../lib/http'
import { changeLabel, removeLabel } from '../lib/label-api'
import { isLabelId } from '../lib/labels'

export default async (req: Request, context: Context) => {
  const forbidden = checkOrigin(req)
  if (forbidden) return forbidden
  const user = await requireUser()
  if (user instanceof Response) return user

  // Looked up under the caller's own prefix, so another user's label simply isn't found.
  const { id } = context.params
  if (!isLabelId(id)) return error(404, 'Not found')
  return req.method === 'DELETE' ? removeLabel(user.id, id) : changeLabel(user.id, id, req)
}

export const config: Config = {
  path: '/api/labels/:id',
  method: ['PATCH', 'DELETE'],
}
