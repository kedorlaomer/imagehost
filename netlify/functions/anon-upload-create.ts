import type { Config } from '@netlify/functions'
import { checkOrigin } from '../lib/http'
import { ANONYMOUS_OWNER } from '../lib/storage'
import { createUpload } from '../lib/uploads'

// Anonymous uploads are write-only: images only, and nothing about them can be read
// back or deleted through the API. The upload token returned here authorizes the
// remaining steps of this one upload.
export default async (req: Request) => {
  const forbidden = checkOrigin(req)
  if (forbidden) return forbidden
  return createUpload(ANONYMOUS_OWNER, req, { imagesOnly: true, withToken: true })
}

export const config: Config = {
  path: '/api/anonymous/uploads',
  method: 'POST',
  rateLimit: { windowLimit: 20, windowSize: 60, aggregateBy: ['ip', 'domain'] },
}
