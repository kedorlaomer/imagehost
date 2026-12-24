import { beforeEach, describe, expect, it, vi } from 'vitest'
import { getLabel, labelStore, publicationStore } from '../../netlify/lib/labels'
import { ANONYMOUS_OWNER, dataStore, getRecord, recordStore } from '../../netlify/lib/storage'
import { createLabel, labelsOf, mediaIds, publish, putChunk, someBytes, upload } from '../support/media'
import { admin, alice, bob, call, network, nobody, runScheduled } from '../support/site'

const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR
const START = Date.parse('2026-03-01T00:00:00Z')
const at = (ms: number) => vi.setSystemTime(START + ms)
const cleanup = () => runScheduled('cleanup')
const dataKeys = async () => (await dataStore().list()).blobs.map((b) => b.key)

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: START })
})

describe('unfinished uploads', () => {
  it('can be resumed for 7 days and are then deleted', async () => {
    const { id } = await (await call(alice, 'POST', '/api/uploads', { json: { name: 'x.mp4', type: 'video/mp4', size: 10 } })).json()
    await putChunk(alice, id, 0, someBytes(10))
    at(7 * DAY)
    await cleanup()
    expect((await call(alice, 'GET', `/api/uploads/${id}`)).status).toBe(200)
    expect(await dataKeys()).toHaveLength(1)
    at(7 * DAY + 1)
    await cleanup()
    expect((await call(alice, 'GET', `/api/uploads/${id}`)).status).toBe(404)
    expect(await dataKeys()).toEqual([])
  })

  it('are deleted after a day when anonymous', async () => {
    const { id } = await (await call(nobody, 'POST', '/api/anonymous/uploads', { json: { name: 'x', type: 'image/png', size: 10 } })).json()
    at(DAY)
    await cleanup()
    expect(await getRecord(ANONYMOUS_OWNER, id)).not.toBeNull()
    at(DAY + 1)
    await cleanup()
    expect(await getRecord(ANONYMOUS_OWNER, id)).toBeNull()
  })
})

it('never touches finished media, however old', async () => {
  const { id } = await upload(alice)
  const label = await createLabel(alice, 'x', [id])
  const album = await publish(alice, label.id, 'album')
  const before = await dataKeys()
  at(1000 * DAY)
  await cleanup()
  expect(await mediaIds(alice)).toEqual([id])
  expect(await dataKeys()).toEqual(before)
  expect((await labelsOf(alice))[0].items).toHaveLength(1)
  expect((await call(nobody, 'GET', `/api/public/${album.id}/media/${id}/content`)).status).toBe(200)
})

it('deletes files without a record, once they are an hour old', async () => {
  const kept = await upload(alice)
  const { id } = await upload(alice)
  await recordStore().delete(`${alice.id}/${id}`)
  at(HOUR)
  await cleanup()
  expect(await dataKeys()).toHaveLength(4)
  at(HOUR + 1)
  await cleanup()
  expect((await dataKeys()).every((key) => key.includes(kept.id))).toBe(true)
})

it('takes deleted media off the stored labels, and nothing else', async () => {
  const [gone, kept] = [await upload(alice), await upload(alice)]
  const bobs = await upload(bob)
  const { id } = await createLabel(alice, 'x', [gone.id, kept.id])
  await call(admin, 'POST', '/api/admin/label-items', { json: { changes: [{ label: { owner: alice.id, id }, add: [{ owner: bob.id, id: bobs.id }] }] } })
  await call(alice, 'DELETE', `/api/media/${gone.id}`)
  at(1000)
  await cleanup()
  expect((await getLabel(alice.id, id))!.items.map((i) => i.mediaId)).toEqual([bobs.id, kept.id])
})

it('forgets the URLs of publications whose label is gone, once they are an hour old', async () => {
  const { id } = await createLabel(alice, 'x')
  const kept = await createLabel(alice, 'y')
  await publish(alice, id, 'feed')
  const album = await publish(alice, kept.id, 'album')
  await labelStore().delete(`${alice.id}/${id}`)
  at(HOUR)
  await cleanup()
  expect((await publicationStore().list()).blobs).toHaveLength(2)
  at(HOUR + 1)
  await cleanup()
  expect((await publicationStore().list()).blobs.map((b) => b.key)).toEqual([album.id])
})

it('leaves what it has no time for to the next run', async () => {
  for (let i = 0; i < 3; i++) await call(alice, 'POST', '/api/uploads', { json: { name: 'x', type: 'image/png', size: 10 } })
  at(8 * DAY)
  // Every delete takes 11 of the 20 seconds a run gives itself.
  network.beforeStorage = ({ method, store }) => {
    if (method === 'DELETE' && store === 'media-records') vi.setSystemTime(Date.now() + 11_000)
  }
  await cleanup()
  expect((await recordStore().list()).blobs).toHaveLength(1)
  await cleanup()
  expect((await recordStore().list()).blobs).toEqual([])
})
