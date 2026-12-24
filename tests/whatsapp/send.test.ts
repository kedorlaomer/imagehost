import { describe, expect, it } from 'vitest'
import { newSendId, putSend, readSend, waChunkKey, waDataStore } from '../../netlify/lib/whatsapp/store'
import { dataStore, deleteMedia } from '../../netlify/lib/storage'
import { MAX_OUTBOUND_VIDEO_BYTES, type SendRequest } from '../../shared/whatsapp'
import { largeVideo, pictureCount, someBytes, upload } from '../support/media'
import { alice, bob } from '../support/site'
import { arrive, audio, change, connect, GROUP, image, items, linked, message, MINUTE, MUM, pass, putOnServers, SECOND, socket, START, stateOf, STATUS, synced, until } from '../support/whatsapp'

async function queue(media: SendRequest['media'], more: Partial<SendRequest> = {}): Promise<string> {
  const id = newSendId()
  await putSend(alice.id, { id, chat: MUM, media, createdAt: new Date().toISOString(), state: 'queued', ...more })
  return id
}
const request = async (id: string) => (await readSend(alice.id, id))!
const finished = (id: string) => until(async () => ['sent', 'failed'].includes((await request(id)).state))
const captions = () => socket().sent.map(({ content }) => (content as { caption?: string }).caption)
const bytesOf = (content: object) => ('image' in content ? content.image : (content as { video: unknown }).video) as Buffer

describe('sending', () => {
  it('posts every item in order, with the caption on the first', async () => {
    const [photo, film] = [someBytes(500), someBytes(5 * 1024 * 1024)]
    const a = await upload(alice, { bytes: photo })
    const b = await upload(alice, { name: 'film.mp4', type: 'video/mp4', bytes: film })
    await linked()
    await connect()
    const id = await queue([{ id: a.id }, { id: b.id }], { chat: GROUP, text: 'Look!' })
    await finished(id)
    const { sent } = socket()
    expect(sent.map((s) => s.chat)).toEqual([GROUP, GROUP])
    expect(captions()).toEqual(['Look!', undefined])
    expect(bytesOf(sent[0].content).equals(photo)).toBe(true)
    expect(bytesOf(sent[1].content).equals(film)).toBe(true)
    expect(sent[1].content).toMatchObject({ mimetype: 'video/mp4' })
    expect(await request(id)).toMatchObject({ state: 'sent', results: [{ name: 'photo.jpg', sent: true }, { name: 'film.mp4', sent: true }] })
    expect(await request(id)).not.toHaveProperty('error')
  })

  it('moves the caption on when the first item cannot go', async () => {
    const [gone, refused, fine] = [await upload(alice), await upload(alice), await upload(alice, { name: 'fine.jpg' })]
    await deleteMedia(alice.id, gone.id)
    await linked()
    await connect()
    let first = true
    socket().refuse = () => (first ? ((first = false), Object.assign(new Error('x'), { output: { statusCode: 403 } })) : undefined)
    const id = await queue([gone, refused, fine].map((r) => ({ id: r.id })), { text: 'Look!' })
    await finished(id)
    expect(captions()).toEqual(['Look!'])
    expect(await request(id)).toMatchObject({
      state: 'failed',
      error: 'This media is no longer in the gallery; This chat is not reachable on WhatsApp',
      results: [{ sent: false }, { sent: false }, { name: 'fine.jpg', sent: true }],
    })
  })

  it('sends media of the uploader that is named', async () => {
    const bobs = await upload(bob, { bytes: someBytes(77) })
    await linked()
    await connect()
    const [mine, theirs] = [await queue([{ id: bobs.id }]), await queue([{ id: bobs.id, owner: bob.id }])]
    await finished(mine)
    await finished(theirs)
    expect((await request(mine)).state).toBe('failed')
    expect((await request(theirs)).state).toBe('sent')
    expect(socket().sent).toHaveLength(1)
  })

  it('does not send a file that has lost a part', async () => {
    const { id: mediaId } = await upload(alice, { type: 'video/mp4', bytes: someBytes(5 * 1024 * 1024) })
    const { blobs } = await dataStore().list({ prefix: `${alice.id}/${mediaId}/chunk/` })
    await dataStore().delete(blobs[1].key)
    await linked()
    await connect()
    const id = await queue([{ id: mediaId }])
    await finished(id)
    expect((await request(id)).error).toBe('The file is missing a part and cannot be sent')
    expect(socket().sent).toEqual([])
  })

  it('cuts a video that is too large for WhatsApp, and says so', async () => {
    const bytes = largeVideo(4)
    expect(bytes.length).toBeGreaterThan(MAX_OUTBOUND_VIDEO_BYTES)
    const { id: mediaId } = await upload(alice, { name: 'large.mov', type: 'video/quicktime', bytes })
    await linked()
    await connect()
    const id = await queue([{ id: mediaId }], { text: 'Look!' })
    await finished(id)
    const { results } = await request(id)
    expect(results).toMatchObject([{ name: 'large.mov', sent: true, cut: { originalSize: bytes.length } }])
    const sent = bytesOf(socket().sent[0].content)
    expect(sent.length).toBeLessThanOrEqual(MAX_OUTBOUND_VIDEO_BYTES)
    expect(pictureCount(sent)).toBe(Math.round(results![0].cut!.duration * 25))
    expect(captions()).toEqual(['Look!'])
  }, 60_000)

  it.each([
    ['a WebM that is too large', 'video/webm', 65 * 1024 * 1024, 'This video is larger than WhatsApp accepts (64 MB)'],
    ['a large file that is no real video', 'video/mp4', 65 * 1024 * 1024, 'This video is larger than WhatsApp accepts (64 MB) and could not be cut'],
  ])('does not send %s', async (_, type, size, error) => {
    const { id: mediaId } = await upload(alice, { type, bytes: new Uint8Array(size) })
    await linked()
    await connect()
    const id = await queue([{ id: mediaId }])
    await finished(id)
    expect(await request(id)).toMatchObject({ state: 'failed', error })
    expect(socket().sent).toEqual([])
  })

  it('sends items of the WhatsApp tab from where they are stored', async () => {
    const [photo, note] = [someBytes(500), someBytes(300)]
    await linked()
    await connect()
    arrive(
      message(image(await putOnServers(photo), { caption: 'Theirs' }), { chat: STATUS, from: MUM }),
      message(audio(await putOnServers(note, 'audio'), { ptt: true, seconds: 7 })),
    )
    await synced(2)
    const all = await items()
    const named = (kind: string) => all.filter((i) => i.kind === kind).map((i) => ({ id: i.id, month: i.sentAt.slice(0, 7) }))[0]
    // The caption passes over the voice note, which can't have one.
    const id = await queue([named('audio'), named('image')], { chat: GROUP, text: 'Mine' })
    await finished(id)
    expect((await request(id)).state).toBe('sent')
    const [first, second] = socket().sent.map((s) => s.content as Record<string, unknown>)
    expect(first).toMatchObject({ mimetype: 'audio/ogg; codecs=opus', ptt: true, seconds: 7 })
    expect(first).not.toHaveProperty('caption')
    expect((first.audio as Buffer).equals(note)).toBe(true)
    expect(second).toMatchObject({ mimetype: 'image/jpeg', caption: 'Mine' })
    expect((second.image as Buffer).equals(photo)).toBe(true)
  })

  it("does not send a WhatsApp item that isn't there, or has lost its file", async () => {
    await linked()
    await connect()
    arrive(message(image(await putOnServers(someBytes(9)))))
    await synced(1)
    const [item] = await items()
    const month = item.sentAt.slice(0, 7)
    await waDataStore().delete(waChunkKey(alice.id, item.id, 0))
    const id = await queue([{ id: 'f'.repeat(32), month }, { id: item.id, month }])
    await finished(id)
    expect((await request(id)).results).toMatchObject([
      { sent: false, error: 'This media is no longer on the WhatsApp tab' },
      { sent: false, error: 'The file is missing a part and cannot be sent' },
    ])
    expect(socket().sent).toEqual([])
  })

  it('is not cut short by the end of a run', async () => {
    const { id: mediaId } = await upload(alice)
    await linked()
    const run = await connect()
    socket().sendMessage = () => new Promise((resolve) => setTimeout(resolve, 3 * MINUTE))
    // The second has to wait for longer than a run stays with nothing to do.
    const ids = [await queue([{ id: mediaId }]), await queue([{ id: mediaId }])]
    await until(() => run.ended, 10 * MINUTE)
    expect(await Promise.all(ids.map(async (id) => (await request(id)).state))).toEqual(['sent', 'sent'])
  })

  it('happens before a run ends, even with nothing else to do', async () => {
    const { id: mediaId } = await upload(alice)
    await linked()
    const run = await connect()
    await pass(100 * SECOND)
    const id = await queue([{ id: mediaId }])
    await until(() => run.ended, 5 * MINUTE)
    expect((await request(id)).state).toBe('sent')
  })

  it('takes up again what a run that died was sending, but not what another may still be', async () => {
    const { id: mediaId } = await upload(alice)
    const startedAt = (ago: number) => ({ state: 'sending' as const, startedAt: new Date(START - ago).toISOString() })
    const [dead, recent] = [await queue([{ id: mediaId }], startedAt(11 * MINUTE)), await queue([{ id: mediaId }], startedAt(MINUTE))]
    await linked()
    await connect()
    await finished(dead)
    expect((await request(dead)).state).toBe('sent')
    expect((await request(recent)).state).toBe('sending')
  })

  it('waits for the connection to come back', async () => {
    const { id: mediaId } = await upload(alice)
    await linked()
    await connect()
    const before = socket()
    before.close(408)
    const id = await queue([{ id: mediaId }])
    await finished(id)
    expect(before.sent).toEqual([])
    expect(socket()).not.toBe(before)
    expect((await request(id)).state).toBe('sent')
  })
})

it('forgets a finished post after half an hour', async () => {
  const old = await queue([], { state: 'sent', createdAt: new Date(START - 31 * MINUTE).toISOString() })
  await linked()
  await connect()
  await pass(5 * SECOND)
  expect(await readSend(alice.id, old)).toBeNull()
})

it('asks once for a fresh address book', async () => {
  await linked({ contactsSynced: 0 })
  await connect()
  await until(async () => (await stateOf()).contactsSynced === 1)
  expect(socket().resyncs).toHaveLength(1)
  await until(async () => !(await stateOf()).runId, 10 * MINUTE)
  await connect()
  await pass(5 * SECOND)
  expect(socket().resyncs).toEqual([])
})

it('asks once for statuses older than the oldest one, when told to', async () => {
  await linked()
  await connect()
  const at = START - 5 * MINUTE
  arrive(message(image(await putOnServers(someBytes(9))), { chat: STATUS, from: MUM, at }))
  await synced(1)
  await until(async () => !(await stateOf()).runId, 10 * MINUTE)
  await change({ requestStatusHistory: true })
  await connect()
  await until(() => socket().historyRequests.length === 1)
  expect(socket().historyRequests).toEqual([{ count: 50, before: at }])
  expect(await stateOf()).not.toHaveProperty('requestStatusHistory')
})
