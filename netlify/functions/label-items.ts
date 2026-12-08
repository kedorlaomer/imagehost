import type { Config, Context } from '@netlify/functions'
import { checkOrigin, error, requireUser } from '../lib/http'
import { changeLabelItems } from '../lib/label-api'
import { isLabelId } from '../lib/labels'

// Adds media to a label and takes media off it, in one request: { add, remove }.
export default async (req: Request, context: Context) => {
  const forbidden = checkOrigin(req)
  if (forbidden) return forbidden
  const user = await requireUser()
  if (user instanceof Response) return user

  const { id } = context.params
  if (!isLabelId(id)) return error(404, 'Not found')
  return changeLabelItems(user.id, id, req)
}

export const config: Config = {
  path: '/api/labels/:id/items',
  method: 'POST',
}
