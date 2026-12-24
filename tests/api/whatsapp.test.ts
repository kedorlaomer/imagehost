import { describe, expect, it, vi } from 'vitest'
import { dataStore } from '../../netlify/lib/storage'
import {
  authStore,
  getState,
  importKey,
  indexStore,
  listSends,
  messageStore,
  putSend,
  readSend,
  stateStore,
  updateState,
  waChunkKey,
  waDataStore,
  waThumbnailKey,
  type LinkState,
} from '../../netlify/lib/whatsapp/store'
import { run } from '../../netlify/lib/whatsapp/sync'
import { MAX_IMAGE_BYTES, MAX_THUMBNAIL_BYTES } from '../../shared/media'
import { MAX_OUTBOUND_TEXT, whatsAppItemUrl, type SendRequest, type WhatsAppItem, type WhatsAppPage } from '../../shared/whatsapp'
import { mediaIds, readBytes, someBytes, THUMBNAIL, upload } from '../support/media'
import { admin, alice, bob, call, network, nobody, runScheduled } from '../support/site'

const NOW = new Date('2026-04-10T12:00:00Z')
const freeze = () => vi.useFakeTimers({ toFake: ['Date'], now: NOW })
const ago = (ms: number) => new Date(Date.now() - ms).toISOString()
const ahead = (ms: number) => ago(-ms)
const SECOND = 1000
const HOUR = 60 * 60 * SECOND
const CHAT = '4915112345678@s.whatsapp.net'

const setState = (state: Partial<LinkState>, person = alice) => stateStore().setJSON(person.id, { phase: 'linked', ...state })
const stateOf = async (person = alice) => (await getState(person.id)).state
const live = () => ({ runId: 'run', leaseUntil: ahead(30 * SECOND) })

const itemId = (n: number) => n.toString(16).padStart(32, '0')
const item = (n: number, change: Partial<WhatsAppItem> = {}): WhatsAppItem => ({
  id: itemId(n),
  chat: CHAT,
  fromMe: false,
  isStatus: false,
  sentAt: `2026-04-10T${String(n % 24).padStart(2, '0')}:00:00.000Z`,
  kind: 'image',
  type: 'image/jpeg',
  size: 10,
  state: 'ready',
  hasThumbnail: true,
  ...change,
})

/** Stores items the way the sync run does: by month, each with its file. */
async function store(items: WhatsAppItem[], person = alice) {
  for (const month of new Set(items.map((i) => i.sentAt.slice(0, 7)))) {
    await indexStore().setJSON(`${person.id}/items/${month}`, items.filter((i) => i.sentAt.startsWith(month)))
  }
  for (const i of items) {
    if (i.state !== 'ready') continue
    await waDataStore().set(waChunkKey(person.id, i.id, 0), someBytes(i.size).buffer)
    if (i.hasThumbnail) await waDataStore().set(waThumbnailKey(person.id, i.id), Uint8Array.from(THUMBNAIL).buffer, { metadata: { type: 'image/webp' } })
  }
}
const page = async (query = ''): Promise<WhatsAppPage> => (await call(alice, 'GET', `/api/whatsapp/media${query}`)).json()

describe('status', () => {
  const status = async () => (await call(alice, 'GET', '/api/whatsapp/status')).json()

  it('of an account never linked starts nothing', async () => {
    expect(await status()).toEqual({ phase: 'unlinked', running: false, pending: 0, waiting: 0 })
    expect(network.runs).toEqual([])
    expect((await stateStore().list()).blobs).toEqual([])
  })

  it('starts a run while the tab is open, but only one', async () => {
    freeze()
    await setState({})
    await status()
    expect(await status()).toMatchObject({ phase: 'linked', running: true })
    expect(network.runs).toMatchObject([{ userId: alice.id }])
    vi.setSystemTime(NOW.getTime() + 16 * SECOND)
    await status()
    expect(network.runs).toHaveLength(2)
  })

  it('leaves a connected run alone and tells it somebody is watching', async () => {
    freeze()
    await setState(live())
    expect(await status()).toMatchObject({ running: true })
    expect(network.runs).toEqual([])
    expect((await stateOf()).watchedAt).toBe(NOW.toISOString())
  })

  it('starts another run once the last one is presumed dead', async () => {
    await setState({ runId: 'dead', leaseUntil: ago(SECOND) })
    await status()
    expect(network.runs).toHaveLength(1)
  })

  it('shows the progress of the history only while it moves', async () => {
    await setState({ ...live(), historyProgress: 40, historyAt: ago(SECOND) })
    expect(await status()).toMatchObject({ historyProgress: 40 })
    await setState({ ...live(), historyProgress: 40, historyAt: ago(6 * 60 * SECOND) })
    expect(await status()).not.toHaveProperty('historyProgress')
  })

  it('never gives away what the run keeps to itself', async () => {
    await setState({ ...live(), phoneNumber: '4915112345678' })
    const seen = JSON.stringify(await status())
    expect(seen).not.toContain('4915112345678')
    expect(seen).not.toContain('leaseUntil')
  })
})

describe('linking', () => {
  const link = (json: object = {}) => call(alice, 'POST', '/api/whatsapp/link', { json })

  it('starts pairing afresh, without old credentials', async () => {
    await authStore().set(`${alice.id}/creds`, 'old')
    await authStore().set(`${bob.id}/creds`, 'bobs')
    await setState({ phase: 'logged-out', qr: 'old', error: 'old' })
    expect((await link()).status).toBe(202)
    expect(await stateOf()).toMatchObject({ phase: 'pairing' })
    expect(await stateOf()).not.toHaveProperty('error')
    expect((await authStore().list()).blobs.map((b) => b.key)).toEqual([`${bob.id}/creds`])
    expect(network.runs).toHaveLength(1)
  })

  it('takes a phone number in any spelling, if it can be one', async () => {
    expect((await link({ phoneNumber: '+49 (151) 123-45678' })).status).toBe(202)
    expect((await stateOf()).phoneNumber).toBe('4915112345678')
    for (const phoneNumber of ['1234567', '1234567890123456', '']) expect((await link({ phoneNumber })).status, phoneNumber).toBe(400)
  })

  it.each<Partial<LinkState>>([{ phase: 'linked' }, { phase: 'unlinking' }])('is refused while %j', async (state) => {
    await setState(state)
    expect((await link()).status).toBe(409)
    expect(network.runs).toEqual([])
  })

  it('is refused while a pairing is under way, but not after it died', async () => {
    await setState({ phase: 'pairing', ...live() })
    expect((await link()).status).toBe(409)
    await setState({ phase: 'pairing', runId: 'dead', leaseUntil: ago(SECOND) })
    expect((await link()).status).toBe(202)
  })
})

describe('unlinking', () => {
  const unlink = () => call(alice, 'POST', '/api/whatsapp/unlink')

  it('is left to a run, which logs the device out', async () => {
    await setState({})
    expect((await unlink()).status).toBe(202)
    expect((await stateOf()).phase).toBe('unlinking')
    expect(network.runs).toHaveLength(1)
  })

  it('deletes everything at once when there is no device to log out, but only of that user', async () => {
    for (const person of [alice, bob]) {
      await setState({ phase: 'logged-out' }, person)
      await store([item(1)], person)
      await authStore().set(`${person.id}/creds`, 'x')
      await messageStore().set(`${person.id}/${itemId(1)}`, 'x')
    }
    const { id } = await upload(alice)
    expect((await unlink()).status).toBe(200)
    for (const s of [stateStore(), authStore(), indexStore(), messageStore(), waDataStore()]) {
      const keys = (await s.list()).blobs.map((b) => b.key)
      expect(keys.length).toBeGreaterThan(0)
      expect(keys.every((key) => key.startsWith(bob.id))).toBe(true)
    }
    expect(await mediaIds(alice)).toEqual([id])
  })

  it('keeps the media when only a new pairing is cancelled', async () => {
    await setState({ phase: 'pairing', linkedAt: ago(HOUR), qr: 'x' })
    await store([item(1)])
    expect((await unlink()).status).toBe(200)
    expect(await stateOf()).toMatchObject({ phase: 'logged-out' })
    expect((await page()).items).toHaveLength(1)
  })

  it('has nothing to do for an account never linked', async () => {
    expect((await unlink()).status).toBe(200)
    expect(network.runs).toEqual([])
  })
})

describe('the list', () => {
  it('shows chat media, newest first, with names', async () => {
    await store([item(1), item(3), item(2, { isStatus: true }), item(4, { sentAt: '2026-03-01T00:00:00.000Z' })])
    await indexStore().setJSON(`${alice.id}/names`, { [CHAT]: 'Mum', 'other@g.us': 'Others' })
    await indexStore().setJSON(`${alice.id}/chats`, [{ jid: CHAT, name: '', count: 3, latest: '' }])
    const { items, names, total, chats } = await page()
    expect(items.map((i) => i.id)).toEqual([itemId(3), itemId(1), itemId(4)])
    expect(total).toBe(3)
    expect(names).toEqual({ [CHAT]: 'Mum' })
    expect(chats).toMatchObject([{ jid: CHAT, name: 'Mum' }])
  })

  it('shows statuses for a day', async () => {
    freeze()
    const status = { isStatus: true, chat: 'status@broadcast' }
    await store([item(1, { ...status, sentAt: ago(24 * HOUR - SECOND) }), item(2, { ...status, sentAt: ago(24 * HOUR) })])
    expect((await page('?view=statuses')).items.map((i) => i.id)).toEqual([itemId(1)])
  })

  it('can be narrowed to a chat and a kind', async () => {
    await store([item(1), item(2, { chat: 'x@g.us' }), item(3, { chat: 'x@g.us', kind: 'video' })])
    expect((await page('?chat=x@g.us')).total).toBe(2)
    expect((await page('?chat=x@g.us&kind=video')).items.map((i) => i.id)).toEqual([itemId(3)])
    expect((await call(alice, 'GET', '/api/whatsapp/media?view=secrets')).status).toBe(400)
  })

  it('comes in pages', async () => {
    const many = Array.from({ length: 125 }, (_, i) => item(i, { state: 'pending', sentAt: new Date(NOW.getTime() - i * SECOND).toISOString() }))
    await store(many)
    const [first, second] = [await page(), await page('?offset=120')]
    expect([first.items.length, second.items.length, second.total]).toEqual([120, 5, 125])
    expect(second.chats).toBeUndefined()
    expect([...first.items, ...second.items].map((i) => i.id)).toEqual(many.map((i) => i.id))
  })

  it('shows one of several copies, marked as imported if a worse one was', async () => {
    await store([item(1, { supersededBy: itemId(2) }), item(2, { alternateOf: itemId(1), size: 20 })])
    const { id } = await upload(alice)
    await indexStore().set(importKey(alice.id, itemId(1), id), '')
    expect((await page()).items).toMatchObject([{ id: itemId(2), importedAs: id }])
    await call(alice, 'DELETE', `/api/media/${id}`)
    expect((await page()).items[0].importedAs).toBeUndefined()
  })
})

describe('a file', () => {
  const get = (i: WhatsAppItem, part: 'content' | 'thumbnail', person: typeof alice = alice) => call(person, 'GET', whatsAppItemUrl(i, part))

  it('is served to its user only: not to others, and not to admins', async () => {
    const i = item(1)
    await store([i])
    const res = await get(i, 'content')
    expect(res.headers.get('content-disposition')).toContain('.jpeg')
    expect((await readBytes(res)).equals(someBytes(10))).toBe(true)
    expect((await readBytes(await get(i, 'thumbnail'))).equals(THUMBNAIL)).toBe(true)
    for (const person of [bob, admin]) for (const part of ['content', 'thumbnail'] as const) expect((await get(i, part, person)).status).toBe(404)
  })

  it('is found by its month only', async () => {
    await store([item(1)])
    for (const m of ['', '?m=2026-03', '?m=../x']) expect((await call(alice, 'GET', `/api/whatsapp/media/${itemId(1)}/content${m}`)).status).toBe(404)
  })

  it('is not there before it is downloaded, or after a better copy replaced it', async () => {
    const [pending, superseded] = [item(1, { state: 'pending', hasThumbnail: false }), item(2, { supersededBy: itemId(1) })]
    await store([pending, superseded])
    for (const i of [pending, superseded]) for (const part of ['content', 'thumbnail'] as const) expect((await get(i, part)).status).toBe(404)
  })
})

describe('importing', () => {
  const importItem = (i: WhatsAppItem, person: typeof alice = alice) => call(person, 'POST', whatsAppItemUrl(i, 'import'))

  it('makes an independent copy, and only one', async () => {
    const i = item(5, { width: 3, height: 4 })
    await store([i])
    const res = await importItem(i)
    expect(res.status).toBe(201)
    const record = await res.json()
    expect(record).toMatchObject({ name: 'WhatsApp 2026-04-10 05:00:00.jpeg', size: 10, chunkCount: 1, hasThumbnail: true, width: 3, height: 4 })
    const again = await importItem(i)
    expect([again.status, (await again.json()).id]).toEqual([200, record.id])
    await setState({ phase: 'logged-out' })
    await call(alice, 'POST', '/api/whatsapp/unlink')
    expect((await readBytes(await call(alice, 'GET', `/api/media/${record.id}/content`))).equals(someBytes(10))).toBe(true)
  })

  it('makes a new copy after the first was deleted', async () => {
    await store([item(1)])
    const first = await (await importItem(item(1))).json()
    await call(alice, 'DELETE', `/api/media/${first.id}`)
    expect((await importItem(item(1))).status).toBe(201)
    expect((await mediaIds(alice)).includes(first.id)).toBe(false)
  })

  it('takes only what the gallery can show', async () => {
    const audio = item(1, { kind: 'audio', type: 'audio/ogg' })
    const large = item(2, { size: MAX_IMAGE_BYTES + 1, state: 'ready' })
    const pending = item(3, { state: 'pending' })
    await indexStore().setJSON(`${alice.id}/items/2026-04`, [audio, large, pending])
    expect((await importItem(audio)).status).toBe(415)
    expect((await importItem(large)).status).toBe(413)
    expect((await importItem(pending)).status).toBe(404)
    expect((await importItem(audio, bob)).status).toBe(404)
    expect((await dataStore().list()).blobs).toEqual([])
  })
})

describe('asking again', () => {
  const retry = (i: WhatsAppItem) => call(alice, 'POST', whatsAppItemUrl(i, 'retry'))

  it('is passed on to the run, once per item', async () => {
    await setState({})
    const failed = item(1, { state: 'failed', reason: 'error' })
    await store([failed])
    expect((await retry(failed)).status).toBe(202)
    await retry(failed)
    expect((await stateOf()).retry).toEqual([failed.id])
    expect(network.runs).toHaveLength(1)
  })

  it('is refused when it cannot help', async () => {
    const [ready, viewOnce, failed] = [item(1), item(2, { state: 'unavailable', reason: 'view-once' }), item(3, { state: 'failed' })]
    await store([ready, viewOnce, failed])
    await setState({ phase: 'logged-out' })
    for (const i of [ready, viewOnce, failed]) expect((await retry(i)).status).toBe(409)
    expect((await retry(item(9))).status).toBe(404)
    expect((await stateOf()).retry).toBeUndefined()
  })
})

describe('a thumbnail rendered in the browser', () => {
  const film = item(1, { kind: 'video', type: 'video/mp4', hasThumbnail: false })
  const put = (i: WhatsAppItem, body: Uint8Array<ArrayBuffer> = Uint8Array.from(THUMBNAIL), type = 'image/webp') =>
    call(alice, 'PUT', whatsAppItemUrl(i, 'video-thumbnail'), { body, headers: { 'content-type': type } })

  it('is stored, and the run is told', async () => {
    await setState({})
    await store([film])
    expect((await put(film)).status).toBe(202)
    expect((await stateOf()).thumbnails).toEqual([film.id])
    expect(await waDataStore().get(waThumbnailKey(alice.id, film.id))).not.toBeNull()
  })

  it('is taken only for a video that has none, and only if it is one', async () => {
    await setState({})
    const done = item(2, { kind: 'video', type: 'video/mp4' })
    await store([film, done, item(3)])
    expect((await put(done)).status).toBe(409)
    expect((await put(item(3))).status).toBe(404)
    expect((await put(film, undefined, 'image/png')).status).toBe(415)
    expect((await put(film, new Uint8Array(0))).status).toBe(413)
    expect((await put(film, new Uint8Array(MAX_THUMBNAIL_BYTES + 1))).status).toBe(413)
  })
})

describe('sending', () => {
  const send = (json: object, person: typeof alice = alice) => call(person, 'POST', '/api/whatsapp/send', { json: { chat: CHAT, ...json } })

  it('queues the media with its caption for the run', async () => {
    await setState({})
    const { id } = await upload(alice)
    const res = await send({ media: [{ id }], text: ' Look! ' })
    expect(res.status).toBe(202)
    const request: SendRequest = await res.json()
    expect(request).toMatchObject({ chat: CHAT, media: [{ id }], text: 'Look!', state: 'queued' })
    expect(await readSend(alice.id, request.id)).toEqual(request)
    expect(network.runs).toHaveLength(1)
    expect(await (await call(alice, 'GET', `/api/whatsapp/send/${request.id}`)).json()).toEqual(request)
    expect((await call(bob, 'GET', `/api/whatsapp/send/${request.id}`)).status).toBe(404)
  })

  it('queues an item of the WhatsApp tab', async () => {
    await setState({})
    const media = [{ id: itemId(1), month: '2026-04' }]
    const res = await send({ media })
    expect(res.status).toBe(202)
    expect(await res.json()).toMatchObject({ media, state: 'queued' })
  })

  it('takes a chat, or a number in any spelling', async () => {
    await setState({})
    const { id } = await upload(alice)
    const chatFor = async (chat: string) => (await (await send({ chat, media: [{ id }] })).json()).chat
    expect(await chatFor('123-456@g.us')).toBe('123-456@g.us')
    expect(await chatFor('+49 (151) 123-45678')).toBe(CHAT)
  })

  it.each<[string, object]>([
    ['no chat', { chat: '' }],
    ['a chat that is none', { chat: 'status@broadcast' }],
    ['a number that is too short', { chat: '123456' }],
    ['no media', { media: [] }],
    ['media that is no media', { media: [{ id: '../x' }] }],
    ['a WhatsApp item without a real month', { media: [{ id: itemId(1), month: '../2026' }] }],
    ['a WhatsApp item that is none', { media: [{ id: '00my1cn1qp90f23ff855057bfe', month: '2026-04' }] }],
    ["somebody else's WhatsApp item", { media: [{ owner: bob.id, id: itemId(1), month: '2026-04' }] }],
    ['more than 50 items', { media: Array(51).fill({ id: '00my1cn1qp90f23ff855057bfe' }) }],
    ['a caption that is too long', { text: 'x'.repeat(MAX_OUTBOUND_TEXT + 1) }],
  ])('refuses %s', async (_, json) => {
    await setState({})
    expect((await send({ media: [{ id: '00my1cn1qp90f23ff855057bfe' }], ...json })).status).toBe(400)
    expect(await listSends(alice.id, HOUR)).toEqual([])
  })

  it("lets only an admin send others' media", async () => {
    const { id } = await upload(bob)
    const media = [{ owner: bob.id, id }]
    for (const person of [alice, admin]) await setState({}, person)
    expect((await send({ media })).status).toBe(403)
    expect((await send({ media }, admin)).status).toBe(202)
  })

  it.each(['unlinked', 'pairing', 'logged-out'] as const)('needs a link that works, not one that is %s', async (phase) => {
    await setState({ phase })
    expect((await send({ media: [{ id: '00my1cn1qp90f23ff855057bfe' }] })).status).toBe(409)
  })

  it('stays queued when no run could be started, and the next look starts one', async () => {
    freeze()
    await setState({})
    network.runStatus = 500
    const { id } = await (await send({ media: [{ id: '00my1cn1qp90f23ff855057bfe' }] })).json()
    network.runStatus = 202
    vi.setSystemTime(NOW.getTime() + 16 * SECOND)
    expect(await (await call(alice, 'GET', `/api/whatsapp/send/${id}`)).json()).toMatchObject({ state: 'queued' })
    expect(network.runs).toHaveLength(2)
  })

  it('forgets old requests, but never one still queued', async () => {
    const request = (id: string, state: SendRequest['state'], age: number): SendRequest => ({ id, state, chat: CHAT, media: [], createdAt: ago(age) })
    for (const r of [request('a', 'sent', 2 * HOUR), request('b', 'queued', 2 * HOUR), request('c', 'failed', SECOND)]) await putSend(alice.id, r)
    expect((await listSends(alice.id, HOUR)).map((r) => r.id)).toEqual(['b', 'c'])
    expect(await readSend(alice.id, 'a')).toBeNull()
  })
})

it('offers the chats to send to only while linked', async () => {
  await indexStore().setJSON(`${alice.id}/chats`, [{ jid: CHAT, name: '', count: 1, latest: '' }])
  await indexStore().setJSON(`${alice.id}/names`, { [CHAT]: 'Mum' })
  const chats = async () => (await call(alice, 'GET', '/api/whatsapp/chats')).json()
  expect(await chats()).toMatchObject({ linked: false, chats: [] })
  await setState({})
  expect(await chats()).toMatchObject({ linked: true, chats: [{ jid: CHAT, name: 'Mum' }] })
  expect(network.runs).toEqual([])
})

describe('the run', () => {
  const trigger = (json: unknown) => call(nobody, 'POST', '/api/whatsapp/run', { json, origin: null })

  it('starts only with a signature of this site, for that user, for a minute', async () => {
    freeze()
    vi.mocked(run).mockClear()
    await setState({})
    await call(alice, 'GET', '/api/whatsapp/status')
    const [signed] = network.runs
    for (const forged of [null, {}, { ...signed, signature: '' }, { ...signed, signature: '00'.repeat(32) }, { ...signed, userId: bob.id }, { ...signed, at: signed.at + 1 }]) {
      await trigger(forged)
    }
    expect(run).not.toHaveBeenCalled()
    await trigger(signed)
    expect(run).toHaveBeenCalledExactlyOnceWith({ userId: alice.id, runId: 'test-run' })
    vi.setSystemTime(NOW.getTime() + 61 * SECOND)
    await trigger(signed)
    expect(run).toHaveBeenCalledOnce()
  })

  it('is started daily for every link, and hourly where media is waiting', async () => {
    await setState({}, alice)
    await setState({ waiting: 2 }, bob)
    await setState({ phase: 'logged-out', waiting: 2 }, admin)
    await runScheduled('whatsapp-hourly')
    expect(network.runs.map((r) => r.userId)).toEqual([bob.id])
    await runScheduled('whatsapp-daily')
    expect(network.runs.map((r) => r.userId).sort()).toEqual([alice.id, bob.id].sort())
  })
})

it('loses no change when several are made to the link at once', async () => {
  await setState({ retry: [] })
  const ids = ['a', 'b', 'c', 'd']
  await Promise.all(ids.map((id) => updateState(alice.id, (s) => ({ ...s, retry: [...s.retry!, id] }))))
  expect((await stateOf()).retry!.sort()).toEqual(ids)
})

it('does not bring back a link that is deleted at the same moment', async () => {
  await setState({})
  network.beforeStorage = async ({ method, store }) => {
    if (method !== 'PUT' || store !== 'whatsapp-state') return
    network.beforeStorage = null
    await stateStore().delete(alice.id)
  }
  expect(await (await call(alice, 'GET', '/api/whatsapp/status')).json()).toMatchObject({ phase: 'unlinked' })
  expect((await stateStore().list()).blobs).toEqual([])
  expect(network.runs).toEqual([])
})
