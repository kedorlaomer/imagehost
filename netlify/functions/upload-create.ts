import type { Config } from '@netlify/functions'
import { checkOrigin, requireUser } from '../lib/http'
import { createUpload } from '../lib/uploads'

export default async (req: Request) => {
  const forbidden = checkOrigin(req)
  if (forbidden) return forbidden
  const user = await requireUser()
  if (user instanceof Response) return user
  return createUpload(user.id, req)
}

export const config: Config = {
  path: '/api/uploads',
  method: 'POST',
}
