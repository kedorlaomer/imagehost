import type { Config } from '@netlify/functions'
import { checkOrigin } from '../lib/http'
import { ANONYMOUS_OWNER } from '../lib/storage'
import { createUpload } from '../lib/uploads'

// Anonymous uploads are write-only: images only, and nothing about them can be read
// back or deleted through the API. The upload token returned here authorizes the
// remaining steps of this one upload.
//
// Free plans allow two code-based rate-limit rules per site, so they guard the two
// entry points: creating an upload and sending its bytes. Thumbnail and completion
// requests need the token from a rate-limited create, so they are bounded by it.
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
