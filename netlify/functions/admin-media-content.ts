import type { Config, Context } from '@netlify/functions'
import { error, requireAdmin } from '../lib/http'
import { serveContent } from '../lib/serve'
import { isMediaId, isOwnerId } from '../lib/storage'

export default async (req: Request, context: Context) => {
  const user = await requireAdmin()
  if (user instanceof Response) return user
  const { owner, id } = context.params
  if (!isOwnerId(owner) || !isMediaId(id)) return error(404, 'Not found')
  return serveContent(owner, id, req)
}

export const config: Config = {
  path: '/api/admin/media/:owner/:id/content',
}
