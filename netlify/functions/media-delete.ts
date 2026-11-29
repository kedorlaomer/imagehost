import type { Config, Context } from '@netlify/functions'
import { checkOrigin, error, requireUser } from '../lib/http'
import { deleteMedia, getRecord, isMediaId } from '../lib/storage'

export default async (req: Request, context: Context) => {
  const forbidden = checkOrigin(req)
  if (forbidden) return forbidden
  const user = await requireUser()
  if (user instanceof Response) return user

  const { id } = context.params
  if (!isMediaId(id)) return error(404, 'Not found')
  // Looked up under the caller's own prefix, so another user's id simply isn't found.
  if (!(await getRecord(user.id, id))) return error(404, 'Not found')

  await deleteMedia(user.id, id)
  return new Response(null, { status: 204 })
}

export const config: Config = {
  path: '/api/media/:id',
  method: 'DELETE',
}
