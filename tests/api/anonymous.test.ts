import { describe, expect, it } from 'vitest'
import { ANONYMOUS_OWNER, getRecord } from '../../netlify/lib/storage'
import { MAX_IMAGE_BYTES } from '../../shared/media'
import { mediaIds, someBytes, THUMBNAIL, uploadAnonymously } from '../support/media'
import { alice, call, functions, nobody } from '../support/site'

const base = '/api/anonymous/uploads'
const create = (json: object = {}) => call(nobody, 'POST', base, { json: { name: 'a.jpg', type: 'image/jpeg', size: 10, ...json } })
const steps = (id: string) =>
  [
    ['PUT', `${base}/${id}/chunks/0`, someBytes(10)],
    ['PUT', `${base}/${id}/thumbnail`, THUMBNAIL],
    ['POST', `${base}/${id}/complete`, undefined],
  ] as const

it('takes images only', async () => {
  expect((await create({ type: 'video/mp4' })).status).toBe(415)
  expect((await create({ size: MAX_IMAGE_BYTES + 1 })).status).toBe(413)
  expect((await create()).status).toBe(201)
})

describe('the upload token', () => {
  it('is needed for every step', async () => {
    const { id } = await (await create()).json()
    for (const token of [undefined, '0'.repeat(64)]) {
      for (const [method, path, body] of steps(id)) {
        const headers: Record<string, string> = { 'content-type': 'image/webp', ...(token && { 'x-upload-token': token }) }
        expect((await call(nobody, method, path, { body, headers })).status, path).toBe(401)
      }
    }
  })

  it('opens no other upload', async () => {
    const { uploadToken } = await (await create()).json()
    const { id } = await (await create()).json()
    for (const [method, path, body] of steps(id)) {
      expect((await call(nobody, method, path, { body, headers: { 'x-upload-token': uploadToken } })).status, path).toBe(401)
    }
  })

  it('is stored as a hash, and only until the upload is complete', async () => {
    const { id, uploadToken } = await (await create()).json()
    const record = await getRecord(ANONYMOUS_OWNER, id)
    expect(record?.uploadTokenHash).toMatch(/^[0-9a-f]{64}$/)
    expect(JSON.stringify(record)).not.toContain(uploadToken)
    const headers = { 'x-upload-token': uploadToken, 'content-type': 'image/webp' }
    let last: Response | undefined
    for (const [method, path, body] of steps(id)) last = await call(nobody, method, path, { body, headers })
    expect(await last!.json()).toEqual({ id, status: 'ready' })
    expect(await getRecord(ANONYMOUS_OWNER, id)).not.toHaveProperty('uploadTokenHash')
    for (const [method, path, body] of steps(id).slice(0, 2)) {
      expect((await call(nobody, method, path, { body, headers })).status, path).toBe(409)
    }
  })
})

it('gives nothing back: no list, no file, no status, no delete', async () => {
  const id = await uploadAnonymously()
  expect(await mediaIds(alice)).toEqual([])
  for (const path of ['content', 'thumbnail']) {
    expect((await call(nobody, 'GET', `/api/media/${id}/${path}`)).status).toBe(401)
    expect((await call(alice, 'GET', `/api/media/${id}/${path}`)).status).toBe(404)
  }
  expect((await call(alice, 'DELETE', `/api/media/${id}`)).status).toBe(404)
  expect((await call(alice, 'GET', `/api/uploads/${id}`)).status).toBe(404)
  const methods = functions.filter((f) => f.paths.some((p) => p.startsWith(base))).flatMap((f) => f.methods)
  expect(new Set(methods)).toEqual(new Set(['POST', 'PUT']))
})
