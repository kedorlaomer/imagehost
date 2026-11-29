import type { Config, Context } from '@netlify/functions'
import { checkOrigin, error, requireUser } from '../lib/http'
import { isMediaId } from '../lib/storage'
import { completeUpload } from '../lib/uploads'

export default async (req: Request, context: Context) => {
  const forbidden = checkOrigin(req)
  if (forbidden) return forbidden
  const user = await requireUser()
  if (user instanceof Response) return user

  const { id } = context.params
  if (!isMediaId(id)) return error(404, 'Not found')
  return completeUpload(user.id, id, req)
}

export const config: Config = {
  path: '/api/uploads/:id/complete',
  method: 'POST',
}
