import { getStore } from '@netlify/blobs'
const st = getStore({ name: 'whatsapp-state', siteID: 'dc1c0a82-55e8-4f6c-a9b9-74502e453a41', token: process.env.T })
const s = await st.get((await st.list()).blobs[0].key, { type: 'json' })
console.log({ phase: s.phase, runId: s.runId?.slice(0, 6), leaseUntil: s.leaseUntil, triggeredAt: s.triggeredAt, watchedAt: s.watchedAt, flag: s.requestStatusHistory, pending: s.pending })
