import type { Config } from '@netlify/functions'
import { checkOrigin, json, requireUser } from '../lib/http'
import { deleteEverything, getState, updateState } from '../lib/whatsapp/store'
import { ensureRun } from '../lib/whatsapp/trigger'

// Logs the linked device out and deletes the session and every WhatsApp file. Media
// imported into the gallery is a separate copy and stays. A running sync sees the
// state change and does the logout and delete itself; otherwise a run is started to do it.
export default async (req: Request) => {
  const forbidden = checkOrigin(req)
  if (forbidden) return forbidden
  const user = await requireUser()
  if (user instanceof Response) return user

  const { state } = await getState(user.id)
  if (state.phase === 'unlinked') return json({ ok: true })
  // Cancelling a new pairing after the phone removed the device keeps the media.
  if (state.phase === 'pairing' && state.linkedAt) {
    await updateState(user.id, (s) => (s.phase === 'pairing' ? { ...s, phase: 'logged-out', qr: undefined, pairingCode: undefined } : null))
    return json({ ok: true })
  }
  // Never linked or logged out on the phone: there's no device to log out.
  if (state.phase === 'pairing' || state.phase === 'logged-out') {
    const running = state.runId && state.leaseUntil && Date.parse(state.leaseUntil) > Date.now()
    if (!running) {
      await deleteEverything(user.id)
      return json({ ok: true })
    }
  }
  await updateState(user.id, (s) => ({ ...s, phase: 'unlinking' }))
  await ensureRun(user.id, new URL(req.url).origin, true)
  return json({ ok: true }, 202)
}

export const config: Config = {
  path: '/api/whatsapp/unlink',
  method: 'POST',
}
