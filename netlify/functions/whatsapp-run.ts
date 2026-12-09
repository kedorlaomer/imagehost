import type { Config } from '@netlify/functions'
import { run, newRunId } from '../lib/whatsapp/sync'
import { verifyTrigger } from '../lib/whatsapp/trigger'

// Holds one user's WhatsApp connection for up to ~14 minutes. Started by the other
// WhatsApp functions with a signed request, never by the browser directly.
export default async (req: Request) => {
  const body = (await req.json().catch(() => null)) as { userId?: string; at?: number; signature?: string } | null
  if (!body?.userId || !body.signature || !verifyTrigger(body.userId, Number(body.at), body.signature)) {
    console.warn('whatsapp-run: refused an unsigned or expired trigger')
    return
  }
  await run({ userId: body.userId, runId: newRunId() })
}

export const config: Config = {
  path: '/api/whatsapp/run',
  method: 'POST',
  background: true,
}
