import type { Config, Context } from '@netlify/functions'
import { error, requireUser } from '../lib/http'
import { isMediaId } from '../lib/storage'
import { uploadStatus } from '../lib/uploads'

export default async (_req: Request, context: Context) => {
  const user = await requireUser()
  if (user instanceof Response) return user

  const { id } = context.params
  if (!isMediaId(id)) return error(404, 'Not found')
  return uploadStatus(user.id, id)
}

export const config: Config = {
  path: '/api/uploads/:id',
  method: 'GET',
}
