import type { Config, Context } from '@netlify/functions'
import { checkOrigin, error, requireAdmin } from '../lib/http'
import { deleteMedia, getRecord, isMediaId, isOwnerId } from '../lib/storage'

export default async (req: Request, context: Context) => {
  const forbidden = checkOrigin(req)
  if (forbidden) return forbidden
  const user = await requireAdmin()
  if (user instanceof Response) return user

  const { owner, id } = context.params
  if (!isOwnerId(owner) || !isMediaId(id)) return error(404, 'Not found')
  if (!(await getRecord(owner, id))) return error(404, 'Not found')

  await deleteMedia(owner, id)
  console.log(`admin ${user.id} deleted media ${owner}/${id}`)
  return new Response(null, { status: 204 })
}

export const config: Config = {
  path: '/api/admin/media/:owner/:id',
  method: 'DELETE',
}
