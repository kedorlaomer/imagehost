import { beforeEach, describe, expect, it } from 'vitest'
import { dataPrefix, dataStore, putRecord } from '../../netlify/lib/storage'
import { CHUNK_SIZE } from '../../shared/media'
import { mediaIds, readBytes, someBytes, THUMBNAIL, upload } from '../support/media'
import { alice, bob, call } from '../support/site'

const content = (id: string, range?: string, method = 'GET') =>
  call(alice, method, `/api/media/${id}/content`, { headers: range ? { range } : {} })

describe('a file', () => {
  const size = CHUNK_SIZE + 1000
  const bytes = someBytes(size)
  let id: string
  beforeEach(async () => {
    id = (await upload(alice, { name: 'Ünïcode "x".mp4', type: 'video/mp4', bytes })).id
  })

  it('is served whole, for the browser to keep and never to run', async () => {
    const res = await content(id)
    expect(res.status).toBe(200)
    expect(Object.fromEntries(res.headers)).toMatchObject({
      'content-type': 'video/mp4',
      'content-length': String(size),
      'accept-ranges': 'bytes',
      'cache-control': 'private, max-age=31536000, immutable',
      'x-content-type-options': 'nosniff',
      'content-disposition': `inline; filename*=UTF-8''${encodeURIComponent('Ünïcode "x".mp4')}`,
    })
    expect((await readBytes(res)).equals(bytes)).toBe(true)
  })

  it.each([
    ['the start', 'bytes=0-99', 0, 99],
    ['one byte', 'bytes=0-0', 0, 0],
    ['across two chunks', `bytes=${CHUNK_SIZE - 10}-${CHUNK_SIZE + 9}`, CHUNK_SIZE - 10, CHUNK_SIZE + 9],
    ['the last byte of a chunk', `bytes=${CHUNK_SIZE - 1}-${CHUNK_SIZE - 1}`, CHUNK_SIZE - 1, CHUNK_SIZE - 1],
    ['the first byte of a chunk', `bytes=${CHUNK_SIZE}-${CHUNK_SIZE}`, CHUNK_SIZE, CHUNK_SIZE],
    ['from a byte to the end', `bytes=${size - 5}-`, size - 5, size - 1],
    ['the last bytes', 'bytes=-500', size - 500, size - 1],
    ['more last bytes than there are', `bytes=-${size * 2}`, 0, size - 1],
    ['past the end', `bytes=${size - 5}-${size + 5}`, size - 5, size - 1],
  ])('is served in part: %s', async (_, range, start, end) => {
    const res = await content(id, range)
    expect(res.status).toBe(206)
    expect(res.headers.get('content-range')).toBe(`bytes ${start}-${end}/${size}`)
    expect(res.headers.get('content-length')).toBe(String(end - start + 1))
    expect((await readBytes(res)).equals(bytes.subarray(start, end + 1))).toBe(true)
  })

  it.each([`bytes=${size}-`, 'bytes=-0', 'bytes=-', 'lines=1-2'])('has no %s', async (range) => {
    const res = await content(id, range)
    expect(res.status).toBe(416)
    expect(res.headers.get('content-range')).toBe(`bytes */${size}`)
  })

  it('answers HEAD without the bytes', async () => {
    const res = await content(id, undefined, 'HEAD')
    expect([res.status, res.headers.get('content-length'), (await readBytes(res)).length]).toEqual([200, String(size), 0])
  })

  it('fails rather than leaving a gap when a chunk is missing', async () => {
    const { blobs } = await dataStore().list({ prefix: `${dataPrefix(alice.id, id)}chunk/` })
    await dataStore().delete(blobs[1].key)
    await expect(readBytes(await content(id))).rejects.toThrow('missing')
  })
})

it('serves a file too large for one response in parts that add up', async () => {
  const bytes = someBytes(16 * 1024 * 1024 + 5)
  const { id } = await upload(alice, { type: 'video/mp4', bytes })
  const first = await content(id)
  expect(first.status).toBe(206)
  expect(first.headers.get('content-range')).toBe(`bytes 0-${16 * 1024 * 1024 - 1}/${bytes.length}`)
  const rest = await content(id, `bytes=${16 * 1024 * 1024}-`)
  expect(Buffer.concat([await readBytes(first), await readBytes(rest)]).equals(bytes)).toBe(true)
})

describe('a name cut in the middle of an emoji', () => {
  const name = `${'a'.repeat(199)}😀.jpg`

  it('loses all of the emoji', async () => {
    const record = await upload(alice, { name })
    expect(record.name).toBe('a'.repeat(199))
    expect((await content(record.id)).status).toBe(200)
  })

  it('does not keep a file from an older upload from opening', async () => {
    const record = await upload(alice)
    await putRecord(alice.id, { ...record, name: name.slice(0, 200) })
    const res = await content(record.id)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-disposition')).toContain('%EF%BF%BD')
  })
})

it('serves the thumbnail', async () => {
  const { id } = await upload(alice)
  const res = await call(alice, 'GET', `/api/media/${id}/thumbnail`)
  expect(res.headers.get('content-type')).toBe('image/webp')
  expect((await readBytes(res)).equals(THUMBNAIL)).toBe(true)
})

it("hides one user's media from another", async () => {
  const { id } = await upload(alice)
  expect(await mediaIds(bob)).toEqual([])
  for (const [method, path] of [['GET', '/content'], ['GET', '/thumbnail'], ['DELETE', '']]) {
    expect((await call(bob, method, `/api/media/${id}${path}`)).status, method + path).toBe(404)
  }
  expect(await mediaIds(alice)).toEqual([id])
})

it('deletes everything of an item, and only of that', async () => {
  const kept = await upload(alice)
  const { id } = await upload(alice)
  expect((await call(alice, 'DELETE', `/api/media/${id}`)).status).toBe(204)
  expect(await mediaIds(alice)).toEqual([kept.id])
  expect((await dataStore().list({ prefix: dataPrefix(alice.id, id) })).blobs).toEqual([])
  expect((await dataStore().list({ prefix: dataPrefix(alice.id, kept.id) })).blobs).toHaveLength(2)
  for (const path of ['/content', '/thumbnail']) expect((await call(alice, 'GET', `/api/media/${id}${path}`)).status).toBe(404)
  expect((await call(alice, 'DELETE', `/api/media/${id}`)).status).toBe(404)
})

it.each(['..%2Fx', 'x', '00my1cn1qp90f23ff855057bfe0'])('does not take %s for a media id', async (id) => {
  expect((await content(id)).status).toBe(404)
})
