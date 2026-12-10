import type { Config, Context } from '@netlify/functions'
import { checkOrigin, error, json, requireUser } from '../lib/http'
import { findItem } from '../lib/whatsapp/items'
import { isRetryable } from '../../shared/whatsapp'
import { isItemId, updateState } from '../lib/whatsapp/store'
import { ensureRun } from '../lib/whatsapp/trigger'

// Asks the sync run to download a failed or unavailable item again, including asking
// the phone to re-upload it. Picked up within about 20 seconds by a connected run.
export default async (req: Request, context: Context) => {
  const forbidden = checkOrigin(req)
  if (forbidden) return forbidden
  const user = await requireUser()
  if (user instanceof Response) return user
  const { id } = context.params
  if (!isItemId(id)) return error(404, 'Not found')
  const item = await findItem(user.id, id, req)
  if (!item) return error(404, 'Not found')
  if (!isRetryable(item)) return error(409, 'Nothing to retry')

  const state = await updateState(user.id, (s) =>
    s.phase !== 'linked' ? null : { ...s, retry: [...new Set([...(s.retry ?? []), id])].slice(-100) },
  )
  if (state.phase !== 'linked') return error(409, 'WhatsApp is not linked')
  await ensureRun(user.id, new URL(req.url).origin)
  return json({ ok: true }, 202)
}

export const config: Config = {
  path: '/api/whatsapp/media/:id/retry',
  method: 'POST',
}
