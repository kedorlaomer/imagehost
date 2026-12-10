import type { Config } from '@netlify/functions'
import type { WhatsAppStatus } from '../../shared/whatsapp'
import { json, requireUser } from '../lib/http'
import { getState, updateState } from '../lib/whatsapp/store'
import { ensureRun } from '../lib/whatsapp/trigger'

const WATCH_WRITE_MS = 20_000
/**
 * A history sync counts as under way while batches keep coming. The phone rarely reports
 * 100%, so a figure that hasn't moved for this long is history that has stopped coming.
 */
const HISTORY_STALE_MS = 5 * 60 * 1000

// The tab polls this every few seconds while it is open. Each poll records that the user
// is watching, which keeps the sync run connected, and starts a run if none is.
export default async (req: Request) => {
  const user = await requireUser()
  if (user instanceof Response) return user

  let { state } = await getState(user.id)
  if (state.phase !== 'unlinked') {
    // Written at most every WATCH_WRITE_MS, not on every poll.
    const now = Date.now()
    state = await updateState(user.id, (s) =>
      s.phase === 'unlinked' || (s.watchedAt && now - Date.parse(s.watchedAt) < WATCH_WRITE_MS) ? null : { ...s, watchedAt: new Date(now).toISOString() },
    )
    if (state.phase === 'linked' || state.phase === 'unlinking') await ensureRun(user.id, new URL(req.url).origin)
  }
  const running = !!state.runId && !!state.leaseUntil && Date.parse(state.leaseUntil) > Date.now()
  const status: WhatsAppStatus = {
    phase: state.phase,
    running: running || (!!state.triggeredAt && Date.now() - Date.parse(state.triggeredAt) < 30_000),
    qr: state.qr,
    pairingCode: state.pairingCode,
    me: state.me,
    linkedAt: state.linkedAt,
    lastSyncAt: state.lastSyncAt,
    historyProgress:
      state.historyAt && Date.now() - Date.parse(state.historyAt) < HISTORY_STALE_MS ? state.historyProgress : undefined,
    pending: state.pending ?? 0,
    waiting: state.waiting ?? 0,
    error: state.error,
  }
  return json(status)
}

export const config: Config = {
  path: '/api/whatsapp/status',
  method: 'GET',
}
