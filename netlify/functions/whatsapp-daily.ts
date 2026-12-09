import type { Config } from '@netlify/functions'
import { stateStore, type LinkState } from '../lib/whatsapp/store'
import { ensureRun } from '../lib/whatsapp/trigger'

// Connects every linked account once a day, even if nobody opens the tab: WhatsApp
// removes a linked device that stays offline for about two weeks, and media expires
// from its servers after a while, so it's better fetched early.
export default async () => {
  const origin = process.env.URL
  if (!origin) throw new Error('URL is not set')
  const store = stateStore()
  let started = 0
  for await (const page of store.list({ paginate: true })) {
    for (const { key } of page.blobs) {
      const state = (await store.get(key, { type: 'json' })) as LinkState | null
      if (state?.phase !== 'linked' && state?.phase !== 'unlinking') continue
      try {
        await ensureRun(key, origin)
        started++
      } catch (e) {
        console.error(`whatsapp-daily: could not start a run for ${key.slice(0, 8)}`, e)
      }
    }
  }
  console.log(`whatsapp-daily: checked in on ${started} account(s)`)
}

export const config: Config = {
  schedule: '@daily',
}
