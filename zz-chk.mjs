import { getStore } from '@netlify/blobs'
const opts = { siteID: 'dc1c0a82-55e8-4f6c-a9b9-74502e453a41', token: process.env.T }
const idx = getStore({ name: 'whatsapp-index', ...opts })
const user = (await getStore({ name: 'whatsapp-state', ...opts }).list()).blobs[0].key
const all = []
for (const b of (await idx.list({ prefix: `${user}/items/` })).blobs) all.push(...((await idx.get(b.key, { type: 'json' })) ?? []))
const tally = (l, f) => l.reduce((a, i) => ((a[f(i)] = (a[f(i)] ?? 0) + 1), a), {})
console.log(all.length, 'items', tally(all, (i) => `${i.isStatus ? 'status' : 'chat'}/${i.state}`))
const st = all.filter((i) => i.isStatus)
console.log('statuses by UTC hour', tally(st, (i) => i.sentAt.slice(5, 13)))
const imports = (await idx.list({ prefix: `${user}/imports/` })).blobs.length
const media = (await getStore({ name: 'media-records', ...opts }).list({ prefix: `${user}/` })).blobs.length
console.log('import markers', imports, '· My media records', media)
