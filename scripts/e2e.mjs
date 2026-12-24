// End-to-end check of the upload and read API.
//
// Usage: node scripts/e2e.mjs <base-url> <file>...
//   AUTH_COOKIE="nf_jwt=..."      authenticate with a real Identity session (deployed site)
//   IDENTITY_HEADER="<base64>"    or inject the identity context (netlify dev only)

import { readFile } from 'node:fs/promises'
import { basename, extname } from 'node:path'

const [base, ...files] = process.argv.slice(2)
if (!base || files.length === 0) {
  console.error('usage: node scripts/e2e.mjs <base-url> <file>...')
  process.exit(2)
}

const TYPES = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.mp4': 'video/mp4', '.webm': 'video/webm' }
const THUMBNAIL = Buffer.from('UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoBAAEAAwA0JaQAA3AA/vuUAAA=', 'base64') // 1x1 WebP
const origin = new URL(base).origin
const auth = {
  ...(process.env.AUTH_COOKIE && { cookie: process.env.AUTH_COOKIE }),
  ...(process.env.IDENTITY_HEADER && { 'x-nf-identity-info': process.env.IDENTITY_HEADER }),
}

async function call(path, init = {}) {
  const res = await fetch(base + path, { ...init, headers: { origin, ...auth, ...init.headers } })
  if (!res.ok) throw new Error(`${init.method ?? 'GET'} ${path} -> ${res.status} ${await res.text()}`)
  return res
}

function check(condition, message) {
  if (!condition) throw new Error(`FAILED: ${message}`)
  console.log(`  ok  ${message}`)
}

for (const file of files) {
  const bytes = new Uint8Array(await readFile(file))
  const type = TYPES[extname(file).toLowerCase()]
  console.log(`${basename(file)} (${type}, ${bytes.length} bytes)`)

  const { id, chunkSize, chunkCount } = await (
    await call('/api/uploads', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: basename(file), type, size: bytes.length }),
    })
  ).json()
  check(chunkCount === Math.ceil(bytes.length / chunkSize), `created ${id} with ${chunkCount} chunk(s)`)

  const early = await fetch(`${base}/api/uploads/${id}/complete`, { method: 'POST', headers: { origin, ...auth } })
  check(early.status === 409, 'completing before chunks arrive is refused')

  await call(`/api/uploads/${id}/thumbnail`, { method: 'PUT', headers: { 'content-type': 'image/webp' }, body: THUMBNAIL })

  await Promise.all(
    Array.from({ length: chunkCount }, (_, i) =>
      call(`/api/uploads/${id}/chunks/${i}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/octet-stream' },
        body: bytes.slice(i * chunkSize, (i + 1) * chunkSize),
      }),
    ),
  )
  const record = await (await call(`/api/uploads/${id}/complete`, { method: 'POST' })).json()
  check(record.status === 'ready' && record.size === bytes.length, 'upload completed')

  const { items } = await (await call('/api/media')).json()
  check(items.some((item) => item.id === id), 'appears in the overview')

  const full = await call(`/api/media/${id}/content`)
  const body = new Uint8Array(await full.arrayBuffer())
  if (bytes.length <= 16 * 1024 * 1024) {
    check(full.status === 200 && Buffer.compare(body, bytes) === 0, 'full download is byte-identical')
  } else {
    check(full.status === 206 && Buffer.compare(body, bytes.subarray(0, body.length)) === 0, `oversized file served as a ${body.length}-byte prefix`)
  }

  // A range crossing a chunk boundary, like a <video> seek.
  const start = Math.max(0, Math.min(chunkSize - 1000, bytes.length - 3000))
  const end = Math.min(bytes.length - 1, start + 2999)
  const part = await call(`/api/media/${id}/content`, { headers: { range: `bytes=${start}-${end}` } })
  const partBody = new Uint8Array(await part.arrayBuffer())
  check(
    part.status === 206 &&
      part.headers.get('content-range') === `bytes ${start}-${end}/${bytes.length}` &&
      Buffer.compare(partBody, bytes.subarray(start, end + 1)) === 0,
    `range ${start}-${end} is byte-identical`,
  )

  const suffix = await call(`/api/media/${id}/content`, { headers: { range: 'bytes=-500' } })
  check(Buffer.compare(new Uint8Array(await suffix.arrayBuffer()), bytes.subarray(bytes.length - 500)) === 0, 'suffix range is byte-identical')

  const beyond = await fetch(`${base}/api/media/${id}/content`, { headers: { ...auth, range: `bytes=${bytes.length}-` } })
  check(beyond.status === 416, 'range past the end is 416')

  const thumb = await call(`/api/media/${id}/thumbnail`)
  check(Buffer.compare(new Uint8Array(await thumb.arrayBuffer()), THUMBNAIL) === 0, 'thumbnail is served')

  const crossSiteDelete = await fetch(`${base}/api/media/${id}`, { method: 'DELETE', headers: { ...auth, origin: 'https://evil.example' } })
  check(crossSiteDelete.status === 403, 'cross-origin delete is 403')
  const anonymousDelete = await fetch(`${base}/api/media/${id}`, { method: 'DELETE', headers: { origin } })
  check(anonymousDelete.status === 401, 'anonymous delete is 401')

  const deleted = await call(`/api/media/${id}`, { method: 'DELETE' })
  check(deleted.status === 204, 'delete returns 204')
  const after = await (await call('/api/media')).json()
  check(!after.items.some((item) => item.id === id), 'gone from the overview')
  for (const path of [`/api/media/${id}/content`, `/api/media/${id}/thumbnail`, `/api/media/${id}`]) {
    const res = await fetch(base + path, { method: path.endsWith(id) ? 'DELETE' : 'GET', headers: { origin, ...auth } })
    check(res.status === 404, `${path.endsWith(id) ? 'DELETE' : 'GET'} ${path.replace(id, ':id')} is 404 afterwards`)
  }
}

// An unfinished upload says how far it got, so that only the rest has to be sent.
{
  const size = 4 * 1024 * 1024 + 10
  const { id } = await (
    await call('/api/uploads', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'resume.mp4', type: 'video/mp4', size }),
    })
  ).json()
  const put = (index, length) =>
    call(`/api/uploads/${id}/chunks/${index}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/octet-stream' },
      body: new Uint8Array(length),
    })
  const received = async () => (await (await call(`/api/uploads/${id}`)).json()).received.join()
  check((await received()) === '', 'a new upload has received nothing')
  await put(1, 10)
  check((await received()) === '1', 'an unfinished upload names the chunks that arrived')
  const anonymousStatus = await fetch(`${base}/api/uploads/${id}`)
  check(anonymousStatus.status === 401, 'anonymous upload status is 401')
  await put(0, size - 10)
  const record = await (await call(`/api/uploads/${id}/complete`, { method: 'POST' })).json()
  check(record.status === 'ready' && record.size === size, 'the resumed upload completes')
  await call(`/api/media/${id}`, { method: 'DELETE' })
  const gone = await fetch(`${base}/api/uploads/${id}`, { headers: auth })
  check(gone.status === 404, 'status of a deleted upload is 404')

  const tooLarge = await fetch(`${base}/api/uploads`, {
    method: 'POST',
    headers: { origin, ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'large.mp4', type: 'video/mp4', size: 1024 ** 3 + 1 }),
  })
  check(tooLarge.status === 413, `a video over 1 GB is refused (${(await tooLarge.json()).error})`)
}

// A delete racing a finishing upload must not resurrect the item.
{
  const { id } = await (
    await call('/api/uploads', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'race.jpg', type: 'image/jpeg', size: 10 }),
    })
  ).json()
  await call(`/api/uploads/${id}/chunks/0`, {
    method: 'PUT',
    headers: { 'content-type': 'application/octet-stream' },
    body: new Uint8Array(10),
  })
  await call(`/api/media/${id}`, { method: 'DELETE' })
  const complete = await fetch(`${base}/api/uploads/${id}/complete`, { method: 'POST', headers: { origin, ...auth } })
  check(complete.status === 404, 'completing a deleted upload is refused')
  const { items } = await (await call('/api/media')).json()
  check(!items.some((item) => item.id === id), 'deleted upload stays gone')
}

// Anonymous uploads: write-only, images only, every step guarded by the upload token.
{
  const image = new Uint8Array(await readFile(files.find((f) => TYPES[extname(f).toLowerCase()]?.startsWith('image/'))))
  const anon = (path, init = {}) => fetch(base + path, { ...init, headers: { origin, ...init.headers } })

  const video = await anon('/api/anonymous/uploads', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'v.mp4', type: 'video/mp4', size: 1000 }),
  })
  check(video.status === 415, 'anonymous video upload is refused')

  const created = await anon('/api/anonymous/uploads', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'anon.jpg', type: 'image/jpeg', size: image.length }),
  })
  const { id, uploadToken, chunkSize, chunkCount } = await created.json()
  check(created.status === 201 && /^[0-9a-f]{64}$/.test(uploadToken), 'anonymous upload gets a token')

  const chunk = (headers) =>
    anon(`/api/anonymous/uploads/${id}/chunks/0`, {
      method: 'PUT',
      headers: { 'content-type': 'application/octet-stream', ...headers },
      body: image.slice(0, chunkSize),
    })
  check((await chunk({})).status === 401, 'chunk without token is 401')
  check((await chunk({ 'x-upload-token': '0'.repeat(64) })).status === 401, 'chunk with wrong token is 401')
  check(chunkCount === 1 && (await chunk({ 'x-upload-token': uploadToken })).status === 200, 'chunk with token is accepted')

  const thumb = await anon(`/api/anonymous/uploads/${id}/thumbnail`, {
    method: 'PUT',
    headers: { 'content-type': 'image/webp', 'x-upload-token': uploadToken },
    body: THUMBNAIL,
  })
  check(thumb.status === 200, 'anonymous thumbnail is accepted')

  const noTokenComplete = await anon(`/api/anonymous/uploads/${id}/complete`, { method: 'POST' })
  check(noTokenComplete.status === 401, 'complete without token is 401')
  const complete = await anon(`/api/anonymous/uploads/${id}/complete`, { method: 'POST', headers: { 'x-upload-token': uploadToken } })
  const done = await complete.json()
  check(complete.status === 200 && done.status === 'ready' && Object.keys(done).length === 2, 'anonymous upload completes, revealing only id and status')

  const again = await chunk({ 'x-upload-token': uploadToken })
  check(again.status === 401 || again.status === 409, `finished anonymous upload accepts no more writes (${again.status})`)

  for (const [method, path] of [
    ['GET', `/api/media/${id}/content`],
    ['GET', `/api/media/${id}/thumbnail`],
    ['DELETE', `/api/media/${id}`],
    ['GET', `/api/anonymous/uploads/${id}`],
  ]) {
    const res = await fetch(base + path, { method, headers: { origin } })
    // A 200 here can only be the single-page app's index.html fallback, never media.
    const refused = res.status === 401 || res.status === 404 || res.status === 405 || res.headers.get('content-type')?.startsWith('text/html')
    check(refused, `anonymous ${method} ${path.replace(id, ':id')} is refused (${res.status} ${res.headers.get('content-type')})`)
  }
  const { items } = await (await call('/api/media')).json()
  check(!items.some((item) => item.id === id), 'anonymous upload is not in a signed-in gallery')
  const asUser = await fetch(`${base}/api/media/${id}/content`, { headers: auth })
  check(asUser.status === 404, 'signed-in user cannot read the anonymous upload')
  const userDelete = await fetch(`${base}/api/media/${id}`, { method: 'DELETE', headers: { origin, ...auth } })
  check(userDelete.status === 404, 'signed-in user cannot delete the anonymous upload')
}

const anonymous = await fetch(`${base}/api/media`)
check(anonymous.status === 401, 'anonymous overview is 401')
const crossSite = await fetch(`${base}/api/uploads`, {
  method: 'POST',
  headers: { ...auth, origin: 'https://evil.example', 'content-type': 'application/json' },
  body: '{}',
})
check(crossSite.status === 403, 'cross-origin upload is 403')
console.log('all checks passed')
