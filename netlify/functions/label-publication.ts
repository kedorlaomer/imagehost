import type { Config, Context } from '@netlify/functions'
import { checkOrigin, error, requireUser } from '../lib/http'
import { deletePublication, putPublication } from '../lib/label-api'
import { isLabelId, isPublicationKind } from '../lib/labels'

// PUT creates or changes the label's feed or album; DELETE removes it for good.
export default async (req: Request, context: Context) => {
  const forbidden = checkOrigin(req)
  if (forbidden) return forbidden
  const user = await requireUser()
  if (user instanceof Response) return user

  const { id, kind } = context.params
  if (!isLabelId(id) || !isPublicationKind(kind)) return error(404, 'Not found')
  return req.method === 'DELETE' ? deletePublication(user.id, id, kind) : putPublication(user.id, id, kind, req)
}

export const config: Config = {
  path: '/api/labels/:id/publications/:kind',
  method: ['PUT', 'DELETE'],
}
