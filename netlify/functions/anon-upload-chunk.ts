import type { Config, Context } from '@netlify/functions'
import { checkOrigin, error } from '../lib/http'
import { ANONYMOUS_OWNER, isMediaId } from '../lib/storage'
import { putChunk } from '../lib/uploads'

export default async (req: Request, context: Context) => {
  const forbidden = checkOrigin(req)
  if (forbidden) return forbidden
  const { id, index } = context.params
  if (!isMediaId(id)) return error(404, 'Not found')
  return putChunk(ANONYMOUS_OWNER, id, index, req)
}

export const config: Config = {
  path: '/api/anonymous/uploads/:id/chunks/:index',
  method: 'PUT',
  // An image is at most 4 chunks, so this allows the 20 uploads per minute above.
  rateLimit: { windowLimit: 80, windowSize: 60, aggregateBy: ['ip', 'domain'] },
}
