// One-off: removes from My media the gallery copies made of WhatsApp items that the sync
// has since superseded with a better copy of the same picture or video.
//
// Usage: NETLIFY_AUTH_TOKEN=... node scripts/whatsapp-dedupe-gallery.mjs <site-id> <user-id> [--apply]
//
// Without --apply it only reports. Which copy is better is the sync's decision
// (`supersededBy` in the WhatsApp index); nothing is decided here. A gallery copy of a
// superseded item is only deleted if the user also has a gallery copy of the kept item,
// and every label carrying the one carries the other, so no label, feed or album loses
// anything but the duplicate. Everything else is reported and left alone.

import { getStore } from '@netlify/blobs'

const [siteID, userId] = process.argv.slice(2).filter((a) => !a.startsWith('--'))
const apply = process.argv.includes('--apply')
const token = process.env.NETLIFY_AUTH_TOKEN
if (!siteID || !userId || !token) {
  console.error('usage: NETLIFY_AUTH_TOKEN=... node scripts/whatsapp-dedupe-gallery.mjs <site-id> <user-id> [--apply]')
  process.exit(2)
}
const store = (name) => getStore({ name, siteID, token, consistency: 'strong' })
const index = store('whatsapp-index')
const records = store('media-records')
const data = store('media-data')
const labels = store('labels')

async function keys(s, prefix) {
  const all = []
  for await (const page of s.list({ prefix, paginate: true })) all.push(...page.blobs.map((b) => b.key))
  return all
}

// The index, and the gallery copies made of each item that still exist.
const items = new Map()
for (const key of await keys(index, `${userId}/items/`)) {
  for (const item of (await index.get(key, { type: 'json' })) ?? []) items.set(item.id, item)
}
const existing = new Set((await keys(records, `${userId}/`)).map((k) => k.slice(userId.length + 1)))
const copiesOf = new Map()
for (const key of await keys(index, `${userId}/imports/`)) {
  const [itemId, mediaId] = key.slice(`${userId}/imports/`.length).split('/')
  if (!existing.has(mediaId)) continue
  copiesOf.set(itemId, [...(copiesOf.get(itemId) ?? []), mediaId])
}
const labelKeys = await keys(labels, `${userId}/`)
const labelsOf = new Map()
for (const key of labelKeys) {
  const label = await labels.get(key, { type: 'json' })
  for (const { mediaId } of label?.items ?? []) labelsOf.set(mediaId, new Set([...(labelsOf.get(mediaId) ?? []), key]))
}

/** The item a superseded one was superseded by, following a chain to the end. */
function keptFor(item) {
  const seen = new Set()
  while (item?.supersededBy && !seen.has(item.id)) {
    seen.add(item.id)
    item = items.get(item.supersededBy)
  }
  return item?.supersededBy ? undefined : item
}

const toDelete = []
const skipped = []
for (const [itemId, mediaIds] of copiesOf) {
  const item = items.get(itemId)
  if (!item?.supersededBy) continue
  const kept = keptFor(item)
  const keptCopies = (kept && copiesOf.get(kept.id)) ?? []
  for (const mediaId of mediaIds) {
    const where = labelsOf.get(mediaId) ?? new Set()
    const covered = keptCopies.find((k) => [...where].every((label) => labelsOf.get(k)?.has(label)))
    if (!kept || kept.state !== 'ready') skipped.push({ mediaId, itemId, why: 'the kept copy is not downloaded' })
    else if (keptCopies.length === 0) skipped.push({ mediaId, itemId, keptItem: kept.id, why: 'the kept copy is not in My media' })
    else if (!covered) skipped.push({ mediaId, itemId, keptItem: kept.id, why: 'it is on a label the kept copy is not on' })
    else toDelete.push({ mediaId, itemId, keptItem: kept.id, keptMedia: covered, labels: [...where] })
  }
}

console.log(`${toDelete.length} gallery copies of superseded WhatsApp items to delete, ${skipped.length} left alone`)
for (const s of skipped) console.log(`  skip ${s.mediaId} (item ${s.itemId}${s.keptItem ? `, kept ${s.keptItem}` : ''}): ${s.why}`)
for (const d of toDelete) console.log(`  ${apply ? 'delete' : 'would delete'} ${d.mediaId} (item ${d.itemId}); ${d.keptMedia} (item ${d.keptItem}) stays, on ${d.labels.length} label(s)`)
if (!apply) {
  if (toDelete.length) console.log('Dry run. Pass --apply to delete.')
  process.exit(0)
}

// Off the labels first, so no feed or album shows a deleted item even for a moment;
// conditional writes, retried if the label changed meanwhile.
const doomed = new Set(toDelete.map((d) => d.mediaId))
for (const key of labelKeys) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const current = await labels.getWithMetadata(key, { type: 'json' })
    if (!current?.data?.items.some((i) => doomed.has(i.mediaId))) break
    const next = { ...current.data, items: current.data.items.filter((i) => !doomed.has(i.mediaId)) }
    const { modified } = await labels.setJSON(key, next, { onlyIfMatch: current.etag })
    if (modified) {
      console.log(`  label ${next.name}: ${current.data.items.length - next.items.length} item(s) taken off`)
      break
    }
    if (attempt === 4) throw new Error(`label ${key} kept changing; nothing deleted`)
  }
}
// Then the media, record first (as deleteMedia does), and the import marker.
for (const { mediaId, itemId } of toDelete) {
  await records.delete(`${userId}/${mediaId}`)
  for (const key of await keys(data, `${userId}/${mediaId}/`)) await data.delete(key)
  await index.delete(`${userId}/imports/${itemId}/${mediaId}`)
}
console.log(`deleted ${toDelete.length}`)
