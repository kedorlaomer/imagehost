// End-to-end check of labels, feeds and albums (netlify dev only: identities are injected).
//
// Usage: node scripts/e2e-labels.mjs <base-url> <image-file>
// Simulates two users, an admin and an anonymous visitor.

import { readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'

const [base, file] = process.argv.slice(2)
if (!base || !file) {
  console.error('usage: node scripts/e2e-labels.mjs <base-url> <image-file>')
  process.exit(2)
}
const origin = new URL(base).origin
const bytes = new Uint8Array(await readFile(file))
const THUMBNAIL = Buffer.from('UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoBAAEAAwA0JaQAA3AA/vuUAAA=', 'base64') // 1x1 WebP

const identity = (sub, email, roles = []) =>
  Buffer.from(JSON.stringify({ user: { sub, email, app_metadata: { provider: 'email', roles }, user_metadata: {} } })).toString('base64')
const alice = { 'x-nf-identity-info': identity(randomUUID(), 'alice@example.com') }
const bob = { 'x-nf-identity-info': identity(randomUUID(), 'bob@example.com') }
const root = { 'x-nf-identity-info': identity(randomUUID(), 'root@example.com', ['admin']) }
const aliceId = JSON.parse(Buffer.from(alice['x-nf-identity-info'], 'base64')).user.sub

function check(condition, message) {
  if (!condition) throw new Error(`FAILED: ${message}`)
  console.log(`  ok  ${message}`)
}

/** Sends a request as `who` and returns { status, body }. */
async function as(who, method, path, body) {
  const res = await fetch(base + path, {
    method,
    headers: { origin, ...who, ...(body !== undefined && { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const type = res.headers.get('content-type') ?? ''
  return { status: res.status, type, body: type.includes('json') ? await res.json() : await res.text(), headers: res.headers }
}

async function upload(who, name) {
  const { body } = await as(who, 'POST', '/api/uploads', { name, type: 'image/png', size: bytes.length, width: 64, height: 48 })
  const send = (path, init) => fetch(base + path, { ...init, headers: { origin, ...who, ...init.headers } })
  await send(`/api/uploads/${body.id}/thumbnail`, { method: 'PUT', headers: { 'content-type': 'image/webp' }, body: THUMBNAIL })
  await send(`/api/uploads/${body.id}/chunks/0`, { method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, body: bytes })
  const done = await send(`/api/uploads/${body.id}/complete`, { method: 'POST', headers: {} })
  if (!done.ok) throw new Error(`upload failed: ${done.status}`)
  return body.id
}

const [a1, a2, a3] = [await upload(alice, 'one.png'), await upload(alice, 'two.png'), await upload(alice, 'three.png')]
const b1 = await upload(bob, 'bob.png')

console.log('labels')
let res = await as(alice, 'POST', '/api/labels', { name: 'Holidays', mediaIds: [a1, a2, b1] })
check(res.status === 201, 'create a label with media')
const label = res.body
check(label.items.length === 2 && !label.items.some((i) => i.mediaId === b1), "another user's media is not labelled")
check((await as(alice, 'POST', '/api/labels', { name: ' holidays ' })).status === 409, 'names are unique per user, ignoring case')
check((await as(alice, 'POST', '/api/labels', { name: '' })).status === 400, 'empty name is refused')
check((await as(bob, 'POST', '/api/labels', { name: 'Holidays' })).status === 201, 'another user may use the same name')
check((await as({}, 'GET', '/api/labels')).status === 401, 'anonymous label list is 401')
check((await as(alice, 'POST', '/api/labels', { name: 'x', mediaIds: ['../etc'] })).status === 400, 'malformed media ids are refused')
const crossSite = await fetch(`${base}/api/labels`, {
  method: 'POST',
  headers: { ...alice, origin: 'https://evil.example', 'content-type': 'application/json' },
  body: JSON.stringify({ name: 'evil' }),
})
check(crossSite.status === 403, 'cross-origin label create is 403')

res = await as(alice, 'POST', `/api/labels/${label.id}/items`, { add: [a3, a1], remove: [a2] })
check(res.body.items.map((i) => i.mediaId).join() === [a3, a1].join(), 'add and remove items; new items go first, existing keep their place')
await as(alice, 'POST', `/api/labels/${label.id}/items`, { add: [a2] })
check((await as(bob, 'POST', `/api/labels/${label.id}/items`, { add: [b1] })).status === 404, "another user's label is not found")
check((await as(bob, 'DELETE', `/api/labels/${label.id}`)).status === 404, "another user cannot delete the label")

console.log('publications')
res = await as(alice, 'PUT', `/api/labels/${label.id}/publications/album`, { access: 'token', title: 'Summer' })
const album = res.body.album
check(res.status === 200 && album.access === 'token' && album.token && album.title === 'Summer' && album.enabled, 'publish album with token')
res = await as(alice, 'PUT', `/api/labels/${label.id}/publications/feed`, { access: 'public' })
const feed = res.body.feed
check(feed.access === 'public' && !feed.token && feed.title === 'Holidays' && feed.id !== album.id, 'publish feed publicly; title defaults to the label name')

const albumUrl = (token) => `/api/public/${album.id}/album${token ? `?token=${token}` : ''}`
check((await as({}, 'GET', albumUrl())).status === 404, 'album without token is 404')
check((await as({}, 'GET', albumUrl('0'.repeat(48)))).status === 404, 'album with wrong token is 404')
res = await as({}, 'GET', albumUrl(album.token))
check(res.status === 200 && res.body.title === 'Summer' && res.body.items.length === 3, 'album with token lists the items')
check(res.body.items[0].id === a2, 'album is ordered by time added to the label')
check(!JSON.stringify(res.body).includes(aliceId), 'album does not reveal the owner')
check((await as({}, 'GET', `/api/public/${feed.id}/album`)).status === 404, 'a feed id does not open an album')

const media = (pub, id, part, token) => `/api/public/${pub}/media/${id}/${part}${token ? `?token=${token}` : ''}`
const served = await fetch(base + media(album.id, a1, 'content', album.token))
check(served.status === 200 && Buffer.compare(new Uint8Array(await served.arrayBuffer()), bytes) === 0, 'album file is served with token')
check((await fetch(base + media(album.id, a1, 'thumbnail', album.token))).status === 200, 'album thumbnail is served with token')
check((await fetch(base + media(album.id, a1, 'content'))).status === 404, 'album file without token is 404')
check((await fetch(base + media(album.id, b1, 'content', album.token))).status === 404, 'unlabelled media cannot be fetched through the album')
check((await fetch(base + media(feed.id, a1, 'content'))).status === 200, 'public feed file needs no token')

res = await as({}, 'GET', `/feeds/${feed.id}`)
check(res.status === 200 && res.type.startsWith('application/rss+xml'), 'feed is RSS')
check(res.body.includes('<title>Holidays</title>') && (res.body.match(/<item>/g) ?? []).length === 3, 'feed has the title and every item')
check(res.body.includes(`<enclosure url="${origin}/api/public/${feed.id}/media/${a2}/content"`), 'feed items carry the file as enclosure')
check((await as({}, 'GET', `/feeds/${album.id}`)).status === 404, 'an album id does not open a feed')

console.log('rename, rotate, switch off')
res = await as(alice, 'PATCH', `/api/labels/${label.id}`, { name: 'Summer 2026', description: 'Sun & <sea>' })
check(res.body.name === 'Summer 2026' && res.body.album.id === album.id && res.body.album.title === 'Summer', 'rename keeps the album URL and title')
check(res.body.feed.title === 'Holidays', 'rename keeps the feed title')
check((await as({}, 'GET', `/feeds/${feed.id}`)).body.includes('<description>Sun &amp; &lt;sea&gt;</description>'), 'feed description is the escaped label description')

res = await as(alice, 'POST', `/api/labels/${label.id}/publications/album/rotate-token`)
const rotated = res.body.album.token
check(rotated && rotated !== album.token && res.body.album.id === album.id, 'rotate issues a new token, same URL')
check((await as({}, 'GET', albumUrl(album.token))).status === 404, 'old token no longer opens the album')
check((await fetch(base + media(album.id, a1, 'content', album.token))).status === 404, 'old token no longer opens files')
check((await as({}, 'GET', albumUrl(rotated))).status === 200, 'new token opens the album')
check((await as(alice, 'POST', `/api/labels/${label.id}/publications/feed/rotate-token`)).status === 409, 'a public feed has no token to rotate')

await as(alice, 'PUT', `/api/labels/${label.id}/publications/feed`, { enabled: false })
check((await as({}, 'GET', `/feeds/${feed.id}`)).status === 404, 'switched-off feed is 404')
check((await fetch(base + media(feed.id, a1, 'content'))).status === 404, 'switched-off feed serves no files')
res = await as(alice, 'PUT', `/api/labels/${label.id}/publications/feed`, { enabled: true })
check(res.body.feed.id === feed.id && (await as({}, 'GET', `/feeds/${feed.id}`)).status === 200, 'switched back on under the same URL')

res = await as(alice, 'PUT', `/api/labels/${label.id}/publications/album`, { access: 'public' })
check(!res.body.album.token && (await as({}, 'GET', albumUrl())).status === 200, 'album made public needs no token')
res = await as(alice, 'PUT', `/api/labels/${label.id}/publications/album`, { access: 'token' })
check(res.body.album.token && res.body.album.token !== rotated, 'switching back to token access issues a fresh token')
const albumToken = res.body.album.token

console.log('deleted media')
await as(alice, 'DELETE', `/api/media/${a2}`)
res = await as({}, 'GET', albumUrl(albumToken))
check(res.body.items.length === 2 && !res.body.items.some((i) => i.id === a2), 'deleted media drops out of the album')
check(!(await as(alice, 'GET', '/api/labels')).body.labels[0].items.some((i) => i.mediaId === a2), "and out of the owner's label")
check((await fetch(base + media(album.id, a2, 'content', albumToken))).status === 404, 'and its file is gone')

console.log('admin')
for (const [method, path] of [
  ['GET', '/api/admin/labels'],
  ['DELETE', `/api/admin/labels/${aliceId}/${label.id}`],
  ['PUT', `/api/admin/labels/${aliceId}/${label.id}/publications/feed`],
]) {
  const asUser = await as(alice, method, path, method === 'PUT' ? { enabled: false } : undefined)
  const asNobody = await as({}, method, path, method === 'PUT' ? { enabled: false } : undefined)
  check(asUser.status === 403 && asNobody.status === 401, `${method} ${path.replace(aliceId, ':owner').replace(label.id, ':id')}: user 403, nobody 401`)
}
res = await as(root, 'GET', '/api/admin/labels')
const seen = res.body.labels.find((l) => l.id === label.id)
check(seen?.owner.id === aliceId && seen.itemCount === 2 && seen.album.id === album.id, 'admin sees the label, its owner and publications')
check(seen.album.token === albumToken, 'admin gets the access token, to link the album')
res = await as(root, 'PUT', `/api/admin/labels/${aliceId}/${label.id}/publications/album`, { title: 'Hijacked' })
check(res.status === 400, 'admin cannot change title or access')
res = await as(root, 'PUT', `/api/admin/labels/${aliceId}/${label.id}/publications/album`, { enabled: false })
check(res.status === 200 && !res.body.album.enabled && !res.body.album.token, 'admin can switch an album off, and gets no token back')
check((await as({}, 'GET', albumUrl(albumToken))).status === 404, 'album switched off by admin is 404')
check((await as(root, 'DELETE', `/api/admin/labels/${aliceId}/${label.id}/publications/feed`)).status === 204, 'admin can delete a feed')
check((await as({}, 'GET', `/feeds/${feed.id}`)).status === 404, 'deleted feed is 404')
res = await as(alice, 'PUT', `/api/labels/${label.id}/publications/feed`, {})
check(res.body.feed.id !== feed.id, 're-creating a deleted feed gives it a new URL')

console.log('admin labels for others')
let admin = await as(root, 'GET', `/api/admin/labels/${aliceId}`)
check(admin.status === 200 && admin.body.labels.some((l) => l.id === label.id), "admin lists Alice's labels")
check(!JSON.stringify(admin.body).includes(albumToken), 'without access tokens')
admin = await as(root, 'POST', `/api/admin/labels/${aliceId}/${label.id}/items`, { remove: [a1], add: [b1] })
check(admin.status === 200 && !admin.body.items.some((i) => i.mediaId === a1 || i.mediaId === b1), "admin takes Alice's media off her label; Bob's can't go on it")
admin = await as(root, 'POST', `/api/admin/labels/${aliceId}/${label.id}/items`, { add: [a1] })
check(admin.body.items[0]?.mediaId === a1 && !JSON.stringify(admin.body).includes(albumToken), "admin puts it back, and gets no token back")
admin = await as(root, 'POST', `/api/admin/labels/${aliceId}`, { name: 'Picked by admin', mediaIds: [a1] })
check(admin.status === 201 && admin.body.items.length === 1, 'admin creates a label for Alice')
const own = (await as(alice, 'GET', '/api/labels')).body.labels
check(own.some((l) => l.id === admin.body.id && l.items[0].mediaId === a1), 'Alice sees it as her own')
check((await as(root, 'POST', `/api/admin/labels/${aliceId}`, { name: 'picked BY admin' })).status === 409, "names stay unique per owner")
check((await as(root, 'GET', '/api/admin/labels/anonymous')).status === 404, 'anonymous uploads have no labels')
check((await as(root, 'POST', `/api/admin/labels/${aliceId}/${'0'.repeat(16)}/items`, { add: [a1] })).status === 404, 'unknown label is 404')
for (const [method, path, body] of [
  ['GET', `/api/admin/labels/${aliceId}`],
  ['POST', `/api/admin/labels/${aliceId}`, { name: 'x' }],
  ['POST', `/api/admin/labels/${aliceId}/${label.id}/items`, { add: [a1] }],
]) {
  const asUser = await as(alice, method, path, body)
  const asNobody = await as({}, method, path, body)
  check(asUser.status === 403 && asNobody.status === 401, `${method} ${path.replace(aliceId, ':owner').replace(label.id, ':id')}: user 403, nobody 401`)
}
await as(alice, 'DELETE', `/api/labels/${admin.body.id}`)

console.log('admin labels across users')
const bobId = JSON.parse(Buffer.from(bob['x-nf-identity-info'], 'base64')).user.sub
res = await as(root, 'GET', '/api/admin/label-choices')
const choices = res.body.labels
check(res.status === 200 && choices.length >= 2, 'the admin is offered every label, whoever owns it')
check(choices.every((l) => l.owner && l.owner.id && !l.token && !(l.feed ?? {}).token), 'choices name their owner and carry no token')
const sameName = choices.filter((l) => l.name === 'Holidays')
check(sameName.length === 2 && new Set(sameName.map((l) => l.owner.id)).size === 2, 'two labels of the same name are told apart by their owner')
const bobsHoliday = sameName.find((l) => l.owner.id === bobId)

for (const [method, path, body] of [
  ['GET', '/api/admin/label-choices', undefined],
  ['POST', '/api/admin/label-items', { changes: [] }],
]) {
  const asUser = await as(alice, method, path, body)
  const asNobody = await as({}, method, path, body)
  check(asUser.status === 403 && asNobody.status === 401, `${method} ${path}: user 403, nobody 401`)
}

res = await as(root, 'POST', '/api/admin/label-items', {
  changes: [{ label: { owner: bobId, id: bobsHoliday.id }, add: [{ owner: aliceId, id: a1 }], remove: [] }],
})
check(res.status === 200 && res.body.items.some((i) => i.mediaId === a1 && i.owner === aliceId), "Alice's media goes on Bob's label and names its uploader")
const bobsView = (await as(bob, 'GET', '/api/labels')).body.labels.find((l) => l.id === bobsHoliday.id)
check(bobsView.items.length === 1 && bobsView.items.some((i) => i.mediaId === a1 && i.owner === aliceId), 'Bob sees the media an admin added')
res = await as(root, 'POST', '/api/admin/label-items', { changes: [{ label: { owner: bobId, id: '0'.repeat(16) }, add: [], remove: [] }] })
check(res.status === 404, 'a label that is not there is 404')
res = await as(root, 'POST', '/api/admin/label-items', { changes: [{ label: { owner: bobId, id: bobsHoliday.id }, add: [{ owner: 'nobody' }], remove: [] }] })
check(res.status === 400, 'media that is not there is 400')
res = await as(root, 'POST', '/api/admin/label-items', { changes: [{ label: { owner: bobId, id: bobsHoliday.id }, add: [], remove: [{ owner: aliceId, id: a1 }] }] })
check(res.status === 200 && !res.body.items.some((i) => i.mediaId === a1), "it comes off again")
check((await as(bob, 'GET', '/api/labels')).body.labels.every((l) => l.id !== bobsHoliday.id || l.items.length === 0), 'and Bob is left with none')

res = await as(bob, 'PUT', `/api/labels/${bobsHoliday.id}/publications/album`, { access: 'public' })
check(res.status === 200, 'Bob publishes the label the admin filled')
check((await fetch(base + `/api/public/${res.body.album.id}/media/${a1}/content`)).status === 200, "the file of another uploader's media is served")
check((await fetch(base + `/api/public/${res.body.album.id}/album`)).status === 200, 'the album lists it')

console.log('delete label')
check((await as(alice, 'DELETE', `/api/labels/${label.id}`)).status === 204, 'delete the label')
check((await as(alice, 'GET', '/api/labels')).body.labels.length === 0, 'it is gone')
check((await as({}, 'GET', `/feeds/${res.body.feed.id}`)).status === 404, 'its feed is gone')
check((await as(alice, 'GET', '/api/media')).body.items.some((i) => i.id === a1), 'its media is kept')
const bobLabel = (await as(bob, 'GET', '/api/labels')).body.labels[0]
check((await as(root, 'DELETE', `/api/admin/labels/${JSON.parse(Buffer.from(bob['x-nf-identity-info'], 'base64')).user.sub}/${bobLabel.id}`)).status === 204, "admin deletes Bob's label")

for (const [who, id] of [[alice, a1], [alice, a3], [bob, b1]]) await as(who, 'DELETE', `/api/media/${id}`)
console.log('all label checks passed')
