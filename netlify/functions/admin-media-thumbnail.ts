import type { Config, Context } from '@netlify/functions'
import { error, requireAdmin } from '../lib/http'
import { serveThumbnail } from '../lib/serve'
import { isMediaId, isOwnerId } from '../lib/storage'

export default async (_req: Request, context: Context) => {
  const user = await requireAdmin()
  if (user instanceof Response) return user
  const { owner, id } = context.params
  if (!isOwnerId(owner) || !isMediaId(id)) return error(404, 'Not found')
  return serveThumbnail(owner, id)
}

export const config: Config = {
  path: '/api/admin/media/:owner/:id/thumbnail',
  method: 'GET',
}
