import type { Config } from '@netlify/functions'
import { checkOrigin, requireUser } from '../lib/http'
import { createLabel, listOwnLabels } from '../lib/label-api'

export default async (req: Request) => {
  if (req.method === 'POST') {
    const forbidden = checkOrigin(req)
    if (forbidden) return forbidden
  }
  const user = await requireUser()
  if (user instanceof Response) return user
  return req.method === 'POST' ? createLabel(user.id, req) : listOwnLabels(user.id)
}

export const config: Config = {
  path: '/api/labels',
  method: ['GET', 'POST'],
}
