import type { Config } from '@netlify/functions'
import type { LinkRequest } from '../../shared/whatsapp'
import { checkOrigin, error, json, readJson, requireUser } from '../lib/http'
import { deleteSession, getState, updateState } from '../lib/whatsapp/store'
import { ensureRun } from '../lib/whatsapp/trigger'

// Starts pairing: a QR code by default, or a pairing code for { phoneNumber }.
// Also used to link again after the device was logged out on the phone.
export default async (req: Request) => {
  const forbidden = checkOrigin(req)
  if (forbidden) return forbidden
  const user = await requireUser()
  if (user instanceof Response) return user
  const body = await readJson<LinkRequest>(req)
  if (body instanceof Response) return body

  const phoneNumber = typeof body.phoneNumber === 'string' ? body.phoneNumber.replace(/\D/g, '') : undefined
  if (phoneNumber !== undefined && (phoneNumber.length < 8 || phoneNumber.length > 15)) {
    return error(400, 'Enter the phone number with country code, digits only')
  }

  const { state } = await getState(user.id)
  if (state.phase === 'linked' || state.phase === 'unlinking') return error(409, `WhatsApp is ${state.phase}`)
  if (state.phase === 'pairing' && state.runId && state.leaseUntil && Date.parse(state.leaseUntil) > Date.now()) {
    return error(409, 'Pairing is already under way')
  }
  // A fresh pairing never reuses old credentials.
  await deleteSession(user.id)
  await updateState(user.id, (s) => ({
    ...s,
    phase: 'pairing',
    phoneNumber: phoneNumber || undefined,
    qr: undefined,
    pairingCode: undefined,
    error: undefined,
    historyProgress: undefined,
    runId: undefined,
    leaseUntil: undefined,
    watchedAt: new Date().toISOString(),
  }))
  await ensureRun(user.id, new URL(req.url).origin, true)
  return json({ ok: true }, 202)
}

export const config: Config = {
  path: '/api/whatsapp/link',
  method: 'POST',
}
