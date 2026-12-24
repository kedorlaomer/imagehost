import { describe, expect, it, vi } from 'vitest'
import { getLabel, putNewLabel, updateLabel, type StoredLabel } from '../../netlify/lib/labels'
import { MAX_ITEMS_PER_LABEL, MAX_ITEMS_PER_REQUEST, MAX_LABEL_DESCRIPTION, MAX_LABEL_NAME, MAX_LABELS_PER_USER, type Label } from '../../shared/labels'
import { createLabel, labelsOf, mediaIds, putChunk, someBytes, upload } from '../support/media'
import { alice, bob, call, network } from '../support/site'

const changeItems = (id: string, json: object, person = alice) => call(person, 'POST', `/api/labels/${id}/items`, { json })
const change = (id: string, json: object, person = alice) => call(person, 'PATCH', `/api/labels/${id}`, { json })
const idsOf = (label: Label) => label.items.map((item) => item.mediaId)

describe('creating', () => {
  it('labels media right away, but only media of the user that is there', async () => {
    const mine = await upload(alice)
    const bobs = await upload(bob)
    const unfinished = await (await call(alice, 'POST', '/api/uploads', { json: { name: 'x', type: 'image/png', size: 5 } })).json()
    const label = await createLabel(alice, ' Holidays ', [mine.id, bobs.id, unfinished.id, mine.id])
    expect(label).toMatchObject({ name: 'Holidays', id: expect.stringMatching(/^[0-9a-f]{16}$/) })
    expect(idsOf(label)).toEqual([mine.id])
    expect(await labelsOf(alice)).toEqual([label])
  })

  it('keeps names unique per user, whatever the case', async () => {
    await createLabel(alice, 'Straße')
    expect((await call(alice, 'POST', '/api/labels', { json: { name: ' STRAßE ' } })).status).toBe(409)
    expect((await call(bob, 'POST', '/api/labels', { json: { name: 'Straße' } })).status).toBe(201)
  })

  it.each([
    ['no name', {}],
    ['a blank name', { name: '  ' }],
    ['a name that is no text', { name: 1 }],
    ['a long name', { name: 'x'.repeat(MAX_LABEL_NAME + 1) }],
    ['a long description', { name: 'x', description: 'x'.repeat(MAX_LABEL_DESCRIPTION + 1) }],
    ['malformed media ids', { name: 'x', mediaIds: ['../etc'] }],
    ['media ids that are no list', { name: 'x', mediaIds: 'all' }],
    ['too many media ids', { name: 'x', mediaIds: Array(MAX_ITEMS_PER_REQUEST + 1).fill('00my1cn1qp90f23ff855057bfe') }],
  ])('refuses %s', async (_, json) => {
    expect((await call(alice, 'POST', '/api/labels', { json })).status).toBe(400)
    expect(await labelsOf(alice)).toEqual([])
  })

  it('stops at the most labels a user can have', async () => {
    const label = (i: number): StoredLabel => ({ id: i.toString(16).padStart(16, '0'), name: `L${i}`, createdAt: '2026-01-01T00:00:00Z', items: [] })
    await Promise.all(Array.from({ length: MAX_LABELS_PER_USER }, (_, i) => putNewLabel(alice.id, label(i))))
    expect((await call(alice, 'POST', '/api/labels', { json: { name: 'one more' } })).status).toBe(409)
  })
})

it('lists labels by name', async () => {
  for (const name of ['b', 'C', 'a']) await createLabel(alice, name)
  expect((await labelsOf(alice)).map((l) => l.name)).toEqual(['a', 'b', 'C'])
})

describe('changing', () => {
  it('renames, describes and removes the description', async () => {
    const { id } = await createLabel(alice, 'Old')
    expect(await (await change(id, { name: 'New', description: ' Sun ' })).json()).toMatchObject({ name: 'New', description: 'Sun' })
    expect(await (await change(id, {})).json()).toMatchObject({ name: 'New', description: 'Sun' })
    expect(await (await change(id, { description: '' })).json()).not.toHaveProperty('description')
  })

  it('refuses the name of another label, but not its own in another case', async () => {
    await createLabel(alice, 'Taken')
    const { id } = await createLabel(alice, 'Mine')
    expect((await change(id, { name: 'taken' })).status).toBe(409)
    expect((await change(id, { name: ' ' })).status).toBe(400)
    expect((await change(id, { name: 'MINE' })).status).toBe(200)
  })

  it('puts new items first and leaves the others in place', async () => {
    const [a, b, c] = [await upload(alice), await upload(alice), await upload(alice)].map((r) => r.id)
    const { id } = await createLabel(alice, 'x', [a, b])
    const label: Label = await (await changeItems(id, { add: [c, a], remove: [b] })).json()
    expect(idsOf(label)).toEqual([c, a])
  })

  it('stops at the most items a label can hold', async () => {
    const { id } = await createLabel(alice, 'full')
    const { id: extra } = await upload(alice)
    await updateLabel(alice.id, id, (label) => ({
      ...label,
      items: Array.from({ length: MAX_ITEMS_PER_LABEL }, (_, i) => ({
        mediaId: `00my1cn1qp${i.toString(16).padStart(16, '0')}`,
        addedAt: label.createdAt,
        media: { name: 'x', kind: 'image', type: 'image/png', size: 1, hasThumbnail: false },
      })),
    }))
    expect((await changeItems(id, { add: [extra] })).status).toBe(409)
    expect((await getLabel(alice.id, id))!.items).toHaveLength(MAX_ITEMS_PER_LABEL)
  })

  it('loses nothing when two changes happen at once', async () => {
    const media = [await upload(alice), await upload(alice), await upload(alice)].map((r) => r.id)
    const { id } = await createLabel(alice, 'busy')
    const results = await Promise.all(media.map((m) => changeItems(id, { add: [m] })))
    expect(results.map((r) => r.status)).toEqual([200, 200, 200])
    expect(new Set(idsOf((await labelsOf(alice))[0]))).toEqual(new Set(media))
  })

  it('says so when the label is deleted at the same moment', async () => {
    const { id } = await createLabel(alice, 'x')
    network.beforeStorage = async ({ method, store }) => {
      if (method !== 'PUT' || store !== 'labels') return
      network.beforeStorage = null
      await call(alice, 'DELETE', `/api/labels/${id}`)
    }
    expect((await change(id, { name: 'y' })).status).toBe(404)
    expect(await labelsOf(alice)).toEqual([])
  })

  it('gives up with a reason when the label never holds still', async () => {
    const { id } = await createLabel(alice, 'restless')
    let writes = 0
    network.beforeStorage = async ({ method, store }) => {
      if (method !== 'PUT' || store !== 'labels') return
      const hook = network.beforeStorage
      network.beforeStorage = null
      await updateLabel(alice.id, id, (label) => ({ ...label, description: `change ${++writes}` }))
      network.beforeStorage = hook
    }
    const res = await change(id, { name: 'calm' })
    expect(res.status).toBe(409)
    expect((await res.json()).error).toMatch('try again')
    network.beforeStorage = null
    expect((await labelsOf(alice))[0].name).toBe('restless')
  })
})

describe('deleting', () => {
  it('keeps the media', async () => {
    const { id: mediaId } = await upload(alice)
    const { id } = await createLabel(alice, 'x', [mediaId])
    expect((await call(alice, 'DELETE', `/api/labels/${id}`)).status).toBe(204)
    expect((await call(alice, 'DELETE', `/api/labels/${id}`)).status).toBe(404)
    expect(await labelsOf(alice)).toEqual([])
    expect(await mediaIds(alice)).toEqual([mediaId])
  })

  it('takes deleted media off the labels', async () => {
    const [gone, kept] = [await upload(alice), await upload(alice)]
    await createLabel(alice, 'x', [gone.id, kept.id])
    await call(alice, 'DELETE', `/api/media/${gone.id}`)
    expect(idsOf((await labelsOf(alice))[0])).toEqual([kept.id])
  })
})

it("does not find another user's label in any way", async () => {
  const { id } = await createLabel(alice, 'Private')
  const { id: bobs } = await upload(bob)
  const attempts = [
    change(id, { name: 'Mine now' }, bob),
    changeItems(id, { add: [bobs] }, bob),
    call(bob, 'DELETE', `/api/labels/${id}`),
    call(bob, 'PUT', `/api/labels/${id}/publications/album`, { json: {} }),
    call(bob, 'DELETE', `/api/labels/${id}/publications/album`),
    call(bob, 'POST', `/api/labels/${id}/publications/album/rotate-token`),
  ]
  for (const res of await Promise.all(attempts)) expect(res.status).toBe(404)
  expect(await labelsOf(bob)).toEqual([])
  expect(await labelsOf(alice)).toMatchObject([{ name: 'Private', items: [] }])
})

it('dates an item by when it was labelled, not uploaded', async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-01-01T00:00:00Z') })
  const { id: mediaId } = await upload(alice)
  vi.setSystemTime(new Date('2026-06-01T00:00:00Z'))
  expect((await createLabel(alice, 'x', [mediaId])).items[0].addedAt).toBe('2026-06-01T00:00:00.000Z')
})

it('does not label media whose upload never finished', async () => {
  const { id: mediaId } = await (await call(alice, 'POST', '/api/uploads', { json: { name: 'x', type: 'image/png', size: 5 } })).json()
  const { id } = await createLabel(alice, 'x')
  await changeItems(id, { add: [mediaId] })
  expect((await labelsOf(alice))[0].items).toEqual([])
  await putChunk(alice, mediaId, 0, someBytes(5))
  await call(alice, 'POST', `/api/uploads/${mediaId}/complete`)
  await changeItems(id, { add: [mediaId] })
  expect(idsOf((await labelsOf(alice))[0])).toEqual([mediaId])
})
