import { createHmac, timingSafeEqual } from 'node:crypto'
import { sessionKey, updateState, type LinkState } from './store'

// The sync run is a background function. Only other functions start it, signing
// the user id and a timestamp with a key derived from the session key, so nobody
// can start a run for someone else (or at all) from outside.
const TOKEN_TTL_MS = 60_000
/** Don't start another run within this long of the last one, unless its lease ran out. */
const TRIGGER_GAP_MS = 15_000

function signingKey(): Buffer {
  return createHmac('sha256', sessionKey()).update('whatsapp-sync-trigger').digest()
}

function sign(userId: string, at: number): string {
  return createHmac('sha256', signingKey()).update(`${userId}\n${at}`).digest('hex')
}

export function verifyTrigger(userId: string, at: number, signature: string): boolean {
  if (!Number.isFinite(at) || Math.abs(Date.now() - at) > TOKEN_TTL_MS) return false
  const expected = Buffer.from(sign(userId, at), 'hex')
  const given = Buffer.from(signature, 'hex')
  return given.length === expected.length && timingSafeEqual(given, expected)
}

const isLive = (state: LinkState) => !!state.runId && !!state.leaseUntil && Date.parse(state.leaseUntil) > Date.now()

/**
 * Starts a sync run for the user unless one is connected or was just started.
 * `origin` is this site's URL; the run is a background function at /api/whatsapp/run.
 */
export async function ensureRun(userId: string, origin: string, force = false): Promise<void> {
  const now = Date.now()
  let start = false
  await updateState(userId, (state) => {
    start = false
    if (state.phase === 'unlinked' && !force) return null
    if (isLive(state)) return null
    if (!force && state.triggeredAt && now - Date.parse(state.triggeredAt) < TRIGGER_GAP_MS) return null
    start = true
    return { ...state, triggeredAt: new Date(now).toISOString() }
  })
  if (!start) return
  const res = await fetch(new URL('/api/whatsapp/run', origin), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ userId, at: now, signature: sign(userId, now) }),
  })
  // Background functions answer 202 at once; anything else means it didn't start.
  if (res.status !== 202 && !res.ok) throw new Error(`Starting the WhatsApp sync failed (${res.status})`)
}
