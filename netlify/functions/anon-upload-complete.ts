import type { Config, Context } from '@netlify/functions'
import { checkOrigin, error } from '../lib/http'
import { ANONYMOUS_OWNER, isMediaId } from '../lib/storage'
import { completeUpload } from '../lib/uploads'

export default async (req: Request, context: Context) => {
  const forbidden = checkOrigin(req)
  if (forbidden) return forbidden
  const { id } = context.params
  if (!isMediaId(id)) return error(404, 'Not found')
  return completeUpload(ANONYMOUS_OWNER, id, req)
}

export const config: Config = {
  path: '/api/anonymous/uploads/:id/complete',
  method: 'POST',
  rateLimit: { windowLimit: 20, windowSize: 60, aggregateBy: ['ip', 'domain'] },
}
