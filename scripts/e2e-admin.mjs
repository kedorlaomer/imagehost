// End-to-end check of the admin view (netlify dev only: identities are injected).
//
// Usage: node scripts/e2e-admin.mjs <base-url> <image-file>
// Simulates three people: a regular user, an anonymous visitor and an admin.

import { readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'

const [base, file] = process.argv.slice(2)
if (!base || !file) {
  console.error('usage: node scripts/e2e-admin.mjs <base-url> <image-file>')
  process.exit(2)
}
const origin = new URL(base).origin
const bytes = new Uint8Array(await readFile(file))

const identity = (sub, email, roles = []) =>
  Buffer.from(JSON.stringify({ user: { sub, email, app_metadata: { provider: 'email', roles }, user_metadata: {} } })).toString('base64')
const alice = { 'x-nf-identity-info': identity(randomUUID(), 'alice@example.com') }
const root = { 'x-nf-identity-info': identity(randomUUID(), 'root@example.com', ['admin']) }

function check(condition, message) {
  if (!condition) throw new Error(`FAILED: ${message}`)
  console.log(`  ok  ${message}`)
}

async function upload(prefix, headers) {
  const res = await fetch(`${base}${prefix}`, {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ name: 'pic.jpg', type: 'image/jpeg', size: bytes.length }),
  })
  const { id, uploadToken } = await res.json()
  const token = uploadToken ? { 'x-upload-token': uploadToken } : {}
  await fetch(`${base}${prefix}/${id}/chunks/0`, {
    method: 'PUT',
    headers: { origin, 'content-type': 'application/octet-stream', ...headers, ...token },
    body: bytes,
  })
  const done = await fetch(`${base}${prefix}/${id}/complete`, { method: 'POST', headers: { origin, ...headers, ...token } })
  if (!done.ok) throw new Error(`upload failed: ${done.status}`)
  return id
}

const aliceId = await upload('/api/uploads', alice)
const anonId = await upload('/api/anonymous/uploads', {})
const aliceOwner = JSON.parse(Buffer.from(alice['x-nf-identity-info'], 'base64')).user.sub

const meAlice = await (await fetch(`${base}/api/me`, { headers: alice })).json()
const meRoot = await (await fetch(`${base}/api/me`, { headers: root })).json()
check(meAlice.isAdmin === false && meRoot.isAdmin === true, '/api/me reports the admin role')

for (const [method, path] of [
  ['GET', '/api/admin/media'],
  ['GET', `/api/admin/media/${aliceOwner}/${aliceId}/content`],
  ['GET', `/api/admin/media/${aliceOwner}/${aliceId}/thumbnail`],
  ['DELETE', `/api/admin/media/${aliceOwner}/${aliceId}`],
]) {
  const asUser = await fetch(base + path, { method, headers: { origin, ...alice } })
  const asNobody = await fetch(base + path, { method, headers: { origin } })
  check(asUser.status === 403 && asNobody.status === 401, `${method} ${path.replace(aliceOwner, ':owner').replace(aliceId, ':id')}: user 403, nobody 401`)
}

const { items } = await (await fetch(`${base}/api/admin/media`, { headers: root })).json()
const aliceItem = items.find((item) => item.id === aliceId)
const anonItem = items.find((item) => item.id === anonId)
check(aliceItem?.owner.id === aliceOwner && aliceItem.owner.anonymous === false, "admin sees Alice's upload with its owner")
check(anonItem?.owner.anonymous === true && anonItem.owner.id === 'anonymous', 'admin sees the anonymous upload, marked anonymous')
check(items.every((item) => !('uploadTokenHash' in item)), 'no upload token hashes leak')

const content = await fetch(`${base}/api/admin/media/anonymous/${anonId}/content`, { headers: root })
check(content.status === 200 && Buffer.compare(new Uint8Array(await content.arrayBuffer()), bytes) === 0, 'admin can view the anonymous upload')
const aliceContent = await fetch(`${base}/api/admin/media/${aliceOwner}/${aliceId}/content`, { headers: root })
check(aliceContent.status === 200, "admin can view Alice's upload")
const wrongOwner = await fetch(`${base}/api/admin/media/anonymous/${aliceId}/content`, { headers: root })
check(wrongOwner.status === 404, 'owner and id must match')
const badOwner = await fetch(`${base}/api/admin/media/..%2Fx/${aliceId}/content`, { headers: root })
check(badOwner.status === 404, 'malformed owner is rejected')

const crossSite = await fetch(`${base}/api/admin/media/${aliceOwner}/${aliceId}`, { method: 'DELETE', headers: { ...root, origin: 'https://evil.example' } })
check(crossSite.status === 403, 'cross-origin admin delete is 403')

for (const [owner, id, who] of [[aliceOwner, aliceId, "Alice's"], ['anonymous', anonId, 'the anonymous']]) {
  const res = await fetch(`${base}/api/admin/media/${owner}/${id}`, { method: 'DELETE', headers: { origin, ...root } })
  check(res.status === 204, `admin deletes ${who} upload`)
}
const after = await (await fetch(`${base}/api/admin/media`, { headers: root })).json()
check(!after.items.some((item) => item.id === aliceId || item.id === anonId), 'both are gone from the admin view')
const aliceView = await (await fetch(`${base}/api/media`, { headers: alice })).json()
check(!aliceView.items.some((item) => item.id === aliceId), "and from Alice's own gallery")
console.log('all admin checks passed')
