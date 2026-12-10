import type { Config } from '@netlify/functions'
import { stateStore, type LinkState } from '../lib/whatsapp/store'
import { ensureRun } from '../lib/whatsapp/trigger'

// Connects the accounts with media waiting for the phone, so it is asked again every
// hour: a phone that is offline when asked answers whenever it next is, but only to a
// connected device. Accounts with nothing waiting are left to the daily run.
export default async () => {
  const origin = process.env.URL
  if (!origin) throw new Error('URL is not set')
  const store = stateStore()
  let started = 0
  for await (const page of store.list({ paginate: true })) {
    for (const { key } of page.blobs) {
      const state = (await store.get(key, { type: 'json' })) as LinkState | null
      if (state?.phase !== 'linked' || !state.waiting) continue
      try {
        await ensureRun(key, origin)
        started++
      } catch (e) {
        console.error(`whatsapp-hourly: could not start a run for ${key.slice(0, 8)}`, e)
      }
    }
  }
  if (started) console.log(`whatsapp-hourly: connected ${started} account(s) with media waiting for the phone`)
}

export const config: Config = {
  schedule: '@hourly',
}
