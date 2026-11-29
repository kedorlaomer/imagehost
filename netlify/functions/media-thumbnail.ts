import type { Config, Context } from '@netlify/functions'
import { error, requireUser } from '../lib/http'
import { serveThumbnail } from '../lib/serve'
import { isMediaId } from '../lib/storage'

export default async (_req: Request, context: Context) => {
  const user = await requireUser()
  if (user instanceof Response) return user
  const { id } = context.params
  if (!isMediaId(id)) return error(404, 'Not found')
  return serveThumbnail(user.id, id)
}

export const config: Config = {
  path: '/api/media/:id/thumbnail',
  method: 'GET',
}
