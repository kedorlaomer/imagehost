import { admin as identityAdmin } from '@netlify/identity'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { MAX_LABELS_PER_USER, type AdminLabel, type AdminLabelChoice, type Label } from '../../shared/labels'
import type { AdminMediaRecord } from '../../shared/media'
import { createLabel, labelsOf, mediaIds, publish, readBytes, someBytes, upload, uploadAnonymously } from '../support/media'
import { admin, alice, bob, call, nobody } from '../support/site'

const GONE = 'dead0000-0000-4000-8000-000000000009'
const listed = async <T>(path: string, key: string): Promise<T[]> => (await (await call(admin, 'GET', path)).json())[key]
const allMedia = () => listed<AdminMediaRecord>('/api/admin/media', 'items')

beforeEach(() => {
  vi.spyOn(identityAdmin, 'listUsers').mockResolvedValue([alice, bob, admin].map(({ id, email }) => ({ id, email, name: email.split('@')[0] })) as never)
})

describe('media', () => {
  it("shows everybody's, with who uploaded it, and no upload tokens", async () => {
    const mine = await upload(alice)
    const anonymous = await uploadAnonymously()
    const former = await upload({ id: GONE, email: 'x' })
    const items = await allMedia()
    const ownerOf = (id: string) => items.find((item) => item.id === id)?.owner
    expect(items).toHaveLength(3)
    expect(ownerOf(mine.id)).toEqual({ id: alice.id, anonymous: false, email: alice.email, name: 'alice' })
    expect(ownerOf(anonymous)).toEqual({ id: 'anonymous', anonymous: true })
    expect(ownerOf(former.id)).toEqual({ id: GONE, anonymous: false, deleted: true })
    expect(JSON.stringify(items)).not.toContain('uploadTokenHash')
  })

  it('claims nobody was deleted when the users cannot be listed', async () => {
    vi.mocked(identityAdmin.listUsers).mockRejectedValue(new Error('unavailable'))
    await upload(alice)
    expect((await allMedia())[0].owner).toEqual({ id: alice.id, anonymous: false, deleted: false })
  })

  it('asks for every page of users', async () => {
    const page = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `user-${i}`, email: 'x' }))
    vi.mocked(identityAdmin.listUsers).mockResolvedValueOnce(page(500) as never).mockResolvedValueOnce([alice] as never)
    await upload(alice)
    expect((await allMedia())[0].owner.email).toBe(alice.email)
  })

  it('opens and deletes anybody’s, by uploader and id', async () => {
    const bytes = someBytes(50)
    const { id } = await upload(alice, { bytes })
    const anonymous = await uploadAnonymously(bytes)
    for (const [owner, item] of [[alice.id, id], ['anonymous', anonymous]]) {
      expect((await readBytes(await call(admin, 'GET', `/api/admin/media/${owner}/${item}/content`))).equals(bytes)).toBe(true)
    }
    expect((await call(admin, 'GET', `/api/admin/media/${alice.id}/${id}/thumbnail`)).status).toBe(200)
    expect((await call(admin, 'GET', `/api/admin/media/anonymous/${id}/content`)).status).toBe(404)
    expect((await call(admin, 'GET', `/api/admin/media/..%2Fx/${id}/content`)).status).toBe(404)
    expect((await call(admin, 'DELETE', `/api/admin/media/${bob.id}/${id}`)).status).toBe(404)
    for (const [owner, item] of [[alice.id, id], ['anonymous', anonymous]]) {
      expect((await call(admin, 'DELETE', `/api/admin/media/${owner}/${item}`)).status).toBe(204)
    }
    expect(await allMedia()).toEqual([])
    expect(await mediaIds(alice)).toEqual([])
  })
})

describe('labels of others', () => {
  let photo: string
  let label: Label
  beforeEach(async () => {
    photo = (await upload(alice)).id
    label = await createLabel(alice, 'Holidays', [photo])
  })
  const path = (rest = '') => `/api/admin/labels/${alice.id}${rest}`

  it('are listed with owner, size and what is needed to open them', async () => {
    const album = await publish(alice, label.id, 'album', { access: 'token' })
    const [seen] = await listed<AdminLabel>('/api/admin/labels', 'labels')
    expect(seen).toMatchObject({ id: label.id, itemCount: 1, owner: { email: alice.email }, album: { token: album.token } })
  })

  it('come without tokens wherever they are changed', async () => {
    const { token } = await publish(alice, label.id, 'album', { access: 'token' })
    const responses = [
      await call(admin, 'GET', path()),
      await call(admin, 'GET', '/api/admin/label-choices'),
      await call(admin, 'POST', path(`/${label.id}/items`), { json: { add: [photo] } }),
      await call(admin, 'PUT', path(`/${label.id}/publications/album`), { json: { enabled: true } }),
      await call(admin, 'POST', '/api/admin/label-items', { json: { changes: [{ label: { owner: alice.id, id: label.id }, add: [], remove: [] }] } }),
    ]
    for (const res of responses) {
      expect(res.status, res.url).toBe(200)
      expect(await res.text()).not.toContain(token)
    }
  })

  it('can be created and filled, with media of their owner', async () => {
    const bobs = await upload(bob)
    const res = await call(admin, 'POST', path(), { json: { name: 'Picked', mediaIds: [photo, bobs.id] } })
    expect(res.status).toBe(201)
    const created: Label = await res.json()
    expect(created.items.map((i) => i.mediaId)).toEqual([photo])
    expect((await labelsOf(alice)).map((l) => l.name)).toEqual(['Holidays', 'Picked'])
    expect((await call(admin, 'POST', path(), { json: { name: 'PICKED' } })).status).toBe(409)
    expect((await (await call(admin, 'POST', path(`/${created.id}/items`), { json: { remove: [photo], add: [bobs.id] } })).json()).items).toEqual([])
  })

  it('do not exist for anonymous uploads', async () => {
    expect((await call(admin, 'GET', '/api/admin/labels/anonymous')).status).toBe(404)
    expect((await call(admin, 'POST', '/api/admin/labels/anonymous', { json: { name: 'x' } })).status).toBe(404)
    expect((await call(admin, 'POST', `/api/admin/labels/anonymous/${label.id}/items`, { json: {} })).status).toBe(404)
  })

  it('can be unpublished, but not published or renamed', async () => {
    const publication = path(`/${label.id}/publications/album`)
    expect((await call(admin, 'PUT', publication, { json: { enabled: true } })).status).toBe(404)
    const album = await publish(alice, label.id, 'album')
    expect((await call(admin, 'PUT', publication, { json: { title: 'Hijacked' } })).status).toBe(400)
    expect((await call(admin, 'PUT', publication, { json: { access: 'public' } })).status).toBe(400)
    expect((await call(admin, 'PUT', publication, { json: { enabled: false } })).status).toBe(200)
    expect((await call(nobody, 'GET', `/api/public/${album.id}/album`)).status).toBe(404)
    expect((await call(admin, 'DELETE', publication)).status).toBe(204)
    expect((await labelsOf(alice))[0].album).toBeUndefined()
  })

  it('can be deleted', async () => {
    expect((await call(admin, 'DELETE', path(`/${label.id}`))).status).toBe(204)
    expect((await call(admin, 'DELETE', path(`/${label.id}`))).status).toBe(404)
    expect(await labelsOf(alice)).toEqual([])
  })
})

describe("anybody's media on anybody's label", () => {
  let alices: string
  let bobs: string
  let label: Label
  beforeEach(async () => {
    alices = (await upload(alice)).id
    bobs = (await upload(bob)).id
    label = await createLabel(bob, 'Party', [bobs])
  })
  const apply = (changes: unknown) => call(admin, 'POST', '/api/admin/label-items', { json: { changes } })
  const target = () => ({ owner: bob.id, id: label.id })
  const media = () => ({ owner: alice.id, id: alices })

  it('goes on, names its uploader, is served in the album, and comes off', async () => {
    const res = await apply([{ label: target(), add: [media()], remove: [] }])
    expect(await res.json()).toMatchObject({ items: [{ mediaId: alices, owner: alice.id }, { mediaId: bobs }] })
    const choices = await listed<AdminLabelChoice>('/api/admin/label-choices', 'labels')
    expect(choices).toMatchObject([{ name: 'Party', owner: { id: bob.id }, items: [{ mediaId: alices, owner: alice.id }, { mediaId: bobs }] }])

    const album = await publish(bob, label.id, 'album')
    expect((await (await call(nobody, 'GET', `/api/public/${album.id}/album`)).json()).items).toHaveLength(2)
    expect((await call(nobody, 'GET', `/api/public/${album.id}/media/${alices}/content`)).status).toBe(200)

    await apply([{ label: target(), add: [], remove: [media()] }])
    expect((await labelsOf(bob))[0].items.map((i) => i.mediaId)).toEqual([bobs])
    expect((await call(nobody, 'GET', `/api/public/${album.id}/media/${alices}/content`)).status).toBe(404)
  })

  it('goes away when its uploader deletes it', async () => {
    await apply([{ label: target(), add: [media()], remove: [] }])
    await call(alice, 'DELETE', `/api/media/${alices}`)
    expect((await labelsOf(bob))[0].items.map((i) => i.mediaId)).toEqual([bobs])
  })

  it('changes nothing at all when one of the labels is gone', async () => {
    const missing = { owner: alice.id, id: '0'.repeat(16) }
    const res = await apply([{ label: target(), add: [media()], remove: [] }, { label: missing, add: [media()], remove: [] }])
    expect(res.status).toBe(404)
    expect((await labelsOf(bob))[0].items).toHaveLength(1)
  })

  it.each<[string, () => unknown]>([
    ['no changes', () => undefined],
    ['an empty list', () => []],
    ['too many changes', () => Array(MAX_LABELS_PER_USER + 1).fill({ label: target() })],
    ['a change without a label', () => [{ add: [media()] }]],
    ['the same label twice', () => [{ label: target() }, { label: target() }]],
    ['a label of anonymous uploads', () => [{ label: { owner: 'anonymous', id: label.id } }]],
    ['media without an id', () => [{ label: target(), add: [{ owner: alice.id }] }]],
    ['anonymous media', () => [{ label: target(), add: [{ owner: 'anonymous', id: alices }] }]],
    ['media that is no list', () => [{ label: target(), remove: 'all' }]],
  ])('refuses %s', async (_, changes) => {
    expect((await apply(changes())).status).toBe(400)
    expect((await labelsOf(bob))[0].items).toHaveLength(1)
  })
})
