import type { Config, Context } from '@netlify/functions'
import { checkOrigin, error, requireUser } from '../lib/http'
import { rotateToken } from '../lib/label-api'
import { isLabelId, isPublicationKind } from '../lib/labels'

export default async (req: Request, context: Context) => {
  const forbidden = checkOrigin(req)
  if (forbidden) return forbidden
  const user = await requireUser()
  if (user instanceof Response) return user

  const { id, kind } = context.params
  if (!isLabelId(id) || !isPublicationKind(kind)) return error(404, 'Not found')
  return rotateToken(user.id, id, kind)
}

export const config: Config = {
  path: '/api/labels/:id/publications/:kind/rotate-token',
  method: 'POST',
}
