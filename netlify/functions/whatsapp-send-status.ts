import type { Config, Context } from '@netlify/functions'
import { error, json, requireUser } from '../lib/http'
import { getState, readSend } from '../lib/whatsapp/store'
import { ensureRun } from '../lib/whatsapp/trigger'

// What became of one post, polled by the browser while it waits for the sync run to
// send it. A post still queued also asks for a run, so a post made while no connection
// was up still goes out.
export default async (req: Request, context: Context) => {
  const user = await requireUser()
  if (user instanceof Response) return user
  const { id } = context.params
  const request = await readSend(user.id, id ?? '')
  if (!request) return error(404, 'Not found')
  if (request.state === 'queued') {
    const { state } = await getState(user.id)
    if (state.phase === 'linked') await ensureRun(user.id, new URL(req.url).origin).catch(() => {})
  }
  return json(request)
}

export const config: Config = {
  path: '/api/whatsapp/send/:id',
  method: 'GET',
}