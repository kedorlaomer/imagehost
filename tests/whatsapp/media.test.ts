import { makeEventBuffer, proto, type BaileysEventMap, type WAMessage } from 'baileys'
import { Jimp } from 'jimp'
import { deflateSync } from 'node:zlib'
import { beforeEach, describe, expect, it } from 'vitest'
import { indexStore, waDataStore, waThumbnailKey } from '../../netlify/lib/whatsapp/store'
import { keepEditedMedia } from '../../netlify/lib/whatsapp/media'
import { CHUNK_SIZE } from '../../shared/media'
import { MAX_WHATSAPP_BYTES, type WhatsAppItem } from '../../shared/whatsapp'
import { largeVideo, pictureCount, someBytes } from '../support/media'
import { alice, network } from '../support/site'
import {
  answer, arrive, audio, change, connect, corrupt, DAY, downloads, expire, fileOf, GROUP, history, HOUR, image, items, linked, message, MINUTE, MUM, pass,
  putOnServers, SECOND, servers, socket, START, STATUS, stateOf, synced, until, video,
} from '../support/whatsapp'

const only = async (): Promise<WhatsAppItem> => {
  const all = await items()
  expect(all).toHaveLength(1)
  return all[0]
}
const names = () => indexStore().get(`${alice.id}/names`, { type: 'json' })
const thumbnailOf = async ({ id }: WhatsAppItem) => waDataStore().get(waThumbnailKey(alice.id, id), { type: 'arrayBuffer' })

beforeEach(async () => {
  await linked()
  await connect()
})

describe('what arrives', () => {
  it('is downloaded, decrypted and stored byte for byte', async () => {
    const bytes = someBytes(CHUNK_SIZE + 1000)
    const file = await putOnServers(bytes, 'video')
    arrive(message(video(file, { width: 640, height: 360, seconds: 12, caption: 'Look' }), { pushName: 'Mum' }))
    await synced(1)
    const item = await only()
    expect(item).toMatchObject({ chat: MUM, sender: MUM, fromMe: false, isStatus: false, kind: 'video', type: 'video/mp4', size: bytes.length, state: 'ready', width: 640, duration: 12, caption: 'Look' })
    expect((await fileOf(item))!.equals(bytes)).toBe(true)
    expect(await names()).toEqual({ [MUM]: 'Mum' })
    expect(await stateOf()).toMatchObject({ phase: 'linked' })
  })

  it('is kept once, however often it is sent', async () => {
    const m = message(image(await putOnServers(someBytes(50))))
    arrive(m, m)
    history([m])
    await synced(1)
    arrive(m)
    await pass(10 * SECOND)
    expect(await items()).toHaveLength(1)
    expect(downloads).toHaveLength(1)
  })

  it('is sorted into photos, videos and audio, and nothing else', async () => {
    const file = await putOnServers(someBytes(50))
    arrive(
      message(image(file)),
      message({ ptvMessage: video(await putOnServers(someBytes(50), 'ptv')).videoMessage }),
      message(audio(await putOnServers(someBytes(50), 'audio'), { ptt: true })),
      message({ ephemeralMessage: { message: image(await putOnServers(someBytes(50))) } }),
      message({ conversation: 'hello' }),
      message({ documentMessage: { mimetype: 'application/pdf' } }),
    )
    await synced(4)
    const all = await items()
    expect(all.map((i) => i.kind).sort()).toEqual(['audio', 'image', 'image', 'video'])
    expect(all.find((i) => i.kind === 'audio')).toMatchObject({ voice: true, type: 'audio/ogg' })
  })

  it('has a thumbnail: of the photo itself, or WhatsApp’s own', async () => {
    const photo = await new Jimp({ width: 1000, height: 500, color: 0xff0000ff }).getBuffer('image/png')
    const preview = Buffer.from('a preview')
    const file = await putOnServers(photo)
    arrive(message(image(file, { mimetype: 'image/png' }), { id: 'photo' }), message(video(await putOnServers(someBytes(9), 'video'), { jpegThumbnail: preview }), { id: 'film' }), message(video(await putOnServers(someBytes(9), 'video')), { id: 'bare' }))
    await synced(3)
    const all = await items()
    const picture = await Jimp.read(Buffer.from((await thumbnailOf(all.find((i) => i.kind === 'image')!))!))
    expect([picture.width, picture.height]).toEqual([480, 240])
    const films = all.filter((i) => i.kind === 'video')
    expect(films.map((i) => i.hasThumbnail).sort()).toEqual([false, true])
    expect(Buffer.from((await thumbnailOf(films.find((i) => i.hasThumbnail)!))!).equals(preview)).toBe(true)
  })

  it('in a group names who sent it; what the user sent names nobody', async () => {
    arrive(message(image(await putOnServers(someBytes(9))), { chat: GROUP, from: MUM }), message(image(await putOnServers(someBytes(9))), { chat: GROUP, fromMe: true }))
    await synced(2)
    expect((await items()).map((i) => [i.chat, i.sender, i.fromMe]).sort()).toEqual([[GROUP, MUM, false], [GROUP, undefined, true]].sort())
  })

  it('as a status is kept, marked when it is deleted, and never the user’s own', async () => {
    const theirs = message(image(await putOnServers(someBytes(9))), { chat: STATUS, from: MUM })
    arrive(theirs, message(image(await putOnServers(someBytes(9))), { chat: STATUS, fromMe: true }))
    await synced(1)
    expect(await only()).toMatchObject({ isStatus: true, sender: MUM })
    socket().emit('messages.update', [{ key: theirs.key, update: { messageStubType: 1 } }])
    await until(async () => (await only()).revoked)
    expect((await only()).state).toBe('ready')
  })

  it('from a Channel comes unencrypted, and is checked against its hash', async () => {
    const good = await putOnServers(someBytes(50), 'image', { plain: true })
    const bad = await putOnServers(someBytes(60), 'image', { plain: true })
    corrupt(bad)
    arrive(message(image(good), { id: 'good', at: START }), message(image(bad), { id: 'bad', at: START - DAY }))
    await synced(2)
    expect((await items()).map((i) => i.state)).toEqual(['ready', 'failed'])
  })
})

describe('the history', () => {
  it('fills the list by month, and shows how far it got', async () => {
    const sent = [START - 60 * DAY, START - 30 * DAY, START - DAY]
    history(await Promise.all(sent.map(async (at) => message(image(await putOnServers(someBytes(20))), { at }))), {
      progress: 40,
      contacts: [{ id: MUM, name: 'Mother' }],
      chats: [{ id: GROUP, name: 'Family' }],
    })
    await synced(3)
    expect((await items()).map((i) => Date.parse(i.sentAt))).toEqual(sent.reverse())
    expect((await indexStore().list({ prefix: `${alice.id}/items/` })).blobs).toHaveLength(3)
    expect(await stateOf()).toMatchObject({ historyProgress: 40 })
    expect(await names()).toEqual({ [MUM]: 'Mother', [GROUP]: 'Family' })
    expect(await indexStore().get(`${alice.id}/chats`, { type: 'json' })).toMatchObject([{ jid: MUM, count: 3 }])
  })

  it('never replaces a saved name by one people give themselves', async () => {
    socket().emit('contacts.upsert', [{ id: MUM, name: 'Mother' }])
    arrive(message(image(await putOnServers(someBytes(9))), { pushName: 'xX_Karen_Xx' }))
    await synced(1)
    expect(await names()).toEqual({ [MUM]: 'Mother' })
    socket().emit('contacts.update', [{ id: MUM, name: 'Mama' }])
    await until(async () => ((await names()) as Record<string, string>)[MUM] === 'Mama')
  })
})

describe('a file that is too large', () => {
  it('is left out when it is no video', async () => {
    arrive(message(audio({ ...(await putOnServers(someBytes(9), 'audio')), fileLength: MAX_WHATSAPP_BYTES + 1 })))
    await synced(1)
    const item = await only()
    expect(item.state).toBe('too-large')
    expect(await fileOf(item)).toBeNull()
    expect(downloads).toEqual([])
  })

  it('is noticed even when the message does not say how large it is', async () => {
    const file = await putOnServers(new Uint8Array(MAX_WHATSAPP_BYTES + 1), 'audio')
    arrive(message(audio({ ...file, fileLength: undefined })))
    await synced(1)
    const item = await only()
    expect(item.state).toBe('too-large')
    await until(async () => (await fileOf(item)) === null)
  }, 60_000)

  it('is cut when it is a video, and still plays', async () => {
    const bytes = largeVideo(10)
    expect(bytes.length).toBeGreaterThan(MAX_WHATSAPP_BYTES)
    arrive(message(video(await putOnServers(bytes, 'video'), { mimetype: 'video/quicktime' })))
    await synced(1)
    const item = await only()
    expect(item).toMatchObject({ state: 'ready', cut: { originalSize: bytes.length } })
    expect(item.size).toBeLessThanOrEqual(MAX_WHATSAPP_BYTES)
    expect(item.duration).toBeLessThan(10)
    const stored = (await fileOf(item))!
    expect(stored.length).toBe(item.size)
    expect(pictureCount(stored)).toBe(Math.round(item.duration! * 25))
  }, 120_000)
})

describe('a download that fails', () => {
  it('is tried three times', async () => {
    servers.status = 500
    arrive(message(image(await putOnServers(someBytes(9)))))
    await synced(1)
    expect(await only()).toMatchObject({ state: 'failed', reason: 'error' })
    expect(downloads).toHaveLength(3)
  })

  it('is tried again when the user asks', async () => {
    servers.status = 500
    arrive(message(image(await putOnServers(someBytes(9)))))
    await synced(1)
    servers.status = null
    await change({ retry: [(await only()).id] })
    await until(async () => (await only()).state === 'ready')
    expect(await stateOf()).not.toHaveProperty('retry')
  })

  it('never stores what does not match its key', async () => {
    const file = await putOnServers(someBytes(50))
    corrupt(file)
    arrive(message(image(file)))
    await synced(1)
    expect((await only()).state).toBe('failed')
  })

  it('is not even tried for view-once media, or without a key', async () => {
    const file = await putOnServers(someBytes(9))
    arrive(message(image(file, { viewOnce: true }), { id: 'once', at: START }), message(image({ directPath: file.directPath }), { id: 'keyless', at: START - DAY }))
    await synced(2)
    expect((await items()).map((i) => [i.state, i.reason])).toEqual([['unavailable', 'view-once'], ['unavailable', 'no-key']])
    expect(downloads).toEqual([])
  })
})

describe('the next run', () => {
  const ended = () => until(async () => !(await stateOf()).runId, 20 * MINUTE)

  it('downloads what the last one did not get to', async () => {
    const file = await putOnServers(someBytes(50))
    arrive(message(image(file)))
    await synced(1)
    const [item] = await items()
    await ended()
    downloads.length = 0
    // As if the run had been killed between listing the item and downloading it.
    await indexStore().setJSON(`${alice.id}/items/2026-04`, [{ ...item, state: 'pending' }])
    await connect()
    await synced(1)
    expect((await only()).state).toBe('ready')
    expect(downloads).toEqual([file.directPath])
  })

  it('finds copies among items stored before copies were recognized', async () => {
    arrive(message(image(await putOnServers(someBytes(50)), { width: 100, height: 100 }), { id: 'sd', chat: GROUP, from: MUM }), message(image(await putOnServers(someBytes(60)), { width: 200, height: 200 }), { id: 'hd', chat: GROUP, from: MUM, copyOf: { id: 'sd', as: 'ORIGINAL_IMAGE_DUAL_UPLOAD' } }))
    await until(async () => (await items()).some((i) => i.filesDeleted))
    await ended()
    const forgotten = (await items()).map(({ alternateOf: _, supersededBy: __, filesDeleted: ___, ...i }) => i)
    await indexStore().setJSON(`${alice.id}/items/2026-04`, forgotten)
    await change({ copiesChecked: 0 })
    await connect()
    await until(async () => (await items()).some((i) => i.supersededBy))
    expect((await items()).find((i) => i.supersededBy)).toMatchObject({ width: 100 })
    expect((await stateOf()).copiesChecked).toBe(1)
  })
})

it('marks an item the browser made a thumbnail for', async () => {
  arrive(message(video(await putOnServers(someBytes(50), 'video'))))
  await synced(1)
  const item = await only()
  expect(item.hasThumbnail).toBe(false)
  await change({ thumbnails: [item.id] })
  await until(async () => (await only()).hasThumbnail)
  expect(await stateOf()).not.toHaveProperty('thumbnails')
})

it('takes a preview from the servers, if it is the one the message means', async () => {
  const preview = await putOnServers(someBytes(30), 'thumbnail-video')
  const film = async (sha: Buffer, id: string) => {
    const file = await putOnServers(someBytes(50), 'video')
    // Both files are under the one key of the message.
    const own = await putOnServers(someBytes(30), 'thumbnail-video', { mediaKey: file.mediaKey })
    return message(video(file, { thumbnailDirectPath: own.directPath, thumbnailSha256: sha }), { id })
  }
  arrive(await film(preview.fileSha256, 'right'), await film(Buffer.alloc(32), 'wrong'))
  await synced(2)
  const withPreview = (await items()).filter((i) => i.hasThumbnail)
  expect(withPreview).toHaveLength(1)
  expect(Buffer.from((await thumbnailOf(withPreview[0]))!).equals(someBytes(30))).toBe(true)
})

it('reads the statuses that come with the history, which Baileys leaves out', async () => {
  const status = message(image(await putOnServers(someBytes(40))), { chat: STATUS, from: MUM })
  const { INITIAL_STATUS_V3 } = proto.HistorySync.HistorySyncType
  const batch = proto.HistorySync.encode(proto.HistorySync.fromObject({ syncType: INITIAL_STATUS_V3, statusV3Messages: [status] })).finish()
  arrive(message({ protocolMessage: { historySyncNotification: { syncType: INITIAL_STATUS_V3, initialHistBootstrapInlinePayload: deflateSync(batch) } } }, { fromMe: true }))
  await synced(1)
  expect(await only()).toMatchObject({ isStatus: true, state: 'ready' })
})

describe('a message that came without its media key', () => {
  const { ResultType } = proto.MediaRetryNotification
  /** The phone's answer to the last request, and what Baileys makes of it: without the request id, as it batches events. */
  const resend = (m?: WAMessage, requestId = `resend-${socket().askedToResend.length}`) => {
    const result = m
      ? { mediaUploadResult: ResultType.SUCCESS, placeholderMessageResendResponse: { webMessageInfoBytes: proto.WebMessageInfo.encode(proto.WebMessageInfo.fromObject(m)).finish() } }
      : { mediaUploadResult: ResultType.NOT_FOUND }
    const response = message({ protocolMessage: { peerDataOperationRequestResponseMessage: { stanzaId: requestId, peerDataOperationResult: [result] } } }, { fromMe: true })
    arrive(response, ...(m ? [m] : []))
  }
  const keyless = async () => {
    const bytes = someBytes(70)
    const file = await putOnServers(bytes)
    arrive(message(image({ directPath: file.directPath }), { id: 'keyless' }))
    await synced(1)
    expect(await only()).toMatchObject({ state: 'unavailable', reason: 'no-key' })
    return { bytes, file, whole: message(image(file), { id: 'keyless' }) }
  }
  const askAgain = async () => {
    await change({ retry: [(await only()).id] })
    await until(async () => (await only()).state === 'waiting')
  }

  it('is asked of the phone once the user wants it, and then downloaded', async () => {
    const { bytes, whole } = await keyless()
    expect(socket().askedToResend).toEqual([])
    await askAgain()
    expect(await only()).toMatchObject({ reason: 'no-key' })
    expect(socket().askedToResend).toEqual(['keyless'])
    expect(socket().asked).toEqual([])
    // The phone may address the chat by LID, which makes for another item id.
    resend({ ...whole, key: { ...whole.key, remoteJid: '987654@lid' } })
    await until(async () => (await items()).some((i) => i.state === 'ready'))
    const item = (await items()).find((i) => i.state === 'ready')!
    expect((await fileOf(item))!.equals(bytes)).toBe(true)
    expect(item).not.toHaveProperty('reason')
    expect(await items()).toHaveLength(1)
  })

  it('stays unavailable when the phone has no key either, and can be asked for again', async () => {
    const { file } = await keyless()
    await askAgain()
    resend(message(image({ directPath: file.directPath }), { id: 'keyless' }))
    await until(async () => (await only()).state === 'unavailable')
    expect((await only()).reason).toBe('no-key')
    await askAgain()
    expect(socket().askedToResend).toEqual(['keyless', 'keyless'])
  })

  it('is unavailable at once when the phone does not send it, and can be asked for again', async () => {
    await keyless()
    await askAgain()
    resend()
    await until(async () => (await only()).state === 'unavailable', 10 * SECOND)
    expect(await only()).toMatchObject({ reason: 'no-key' })
    await askAgain()
    expect(socket().askedToResend).toHaveLength(2)
  })

  it('takes an answer that only a later run gets', async () => {
    const { whole } = await keyless()
    await askAgain()
    await until(async () => !(await stateOf()).runId, 10 * MINUTE)
    await connect()
    await pass(30 * SECOND)
    resend(whole, 'resend-1')
    await until(async () => (await only()).state === 'ready')
  })

  it('takes no answer from anybody but the phone', async () => {
    const { whole } = await keyless()
    await askAgain()
    const webMessageInfoBytes = proto.WebMessageInfo.encode(proto.WebMessageInfo.fromObject(whole)).finish()
    arrive(message({ protocolMessage: { peerDataOperationRequestResponseMessage: { stanzaId: 'resend-1', peerDataOperationResult: [{ placeholderMessageResendResponse: { webMessageInfoBytes } }] } } }))
    await pass(5 * SECOND)
    expect((await only()).state).toBe('waiting')
  })

  it('takes its size and its place among the copies from the whole message', async () => {
    const { bytes, file } = await keyless()
    arrive(message(image(await putOnServers(someBytes(40)), { width: 10, height: 10 }), { id: 'sd' }))
    await until(async () => (await items()).some((i) => i.state === 'ready'))
    await change({ retry: [(await items()).find((i) => i.reason === 'no-key')!.id] })
    await until(() => socket().askedToResend.length === 1)
    resend(message(image(file, { width: 100, height: 100 }), { id: 'keyless', copyOf: { id: 'sd', as: 'HD_IMAGE_DUAL_UPLOAD' } }))
    await until(async () => (await items()).some((i) => i.supersededBy))
    expect((await items()).find((i) => !i.supersededBy)).toMatchObject({ state: 'ready', width: 100, height: 100, size: bytes.length })
  })

  it('is asked to be uploaded again when the file is gone by then', async () => {
    const { bytes, file, whole } = await keyless()
    expire(file)
    await askAgain()
    resend(whole)
    await until(() => socket().asked.length === 1)
    answer(whole, await putOnServers(bytes))
    await until(async () => (await only()).state === 'ready')
  })

  it('is not kept when it turns out to be view-once', async () => {
    const { file, whole } = await keyless()
    await askAgain()
    downloads.length = 0
    resend({ ...whole, message: { viewOnceMessageV2: { message: image(file) } } })
    await until(async () => (await only()).state === 'unavailable')
    expect((await only()).reason).toBe('view-once')
    expect(downloads).toEqual([])
  })

  it('is downloaded when a whole copy arrives by itself', async () => {
    const { whole } = await keyless()
    history([whole])
    await until(async () => (await only()).state === 'ready')
  })
})

describe('a caption edited right after sending', () => {
  const edit = (m: WAMessage, caption: string): BaileysEventMap['messages.update'] => [
    { key: m.key, update: { message: { editedMessage: { message: image({}, { caption }) } }, messageTimestamp: Number(m.messageTimestamp) + 60 } },
  ]

  it('does not cost the media its key while Baileys holds the message', async () => {
    const logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, level: 'silent', child: () => logger }
    const collect = (guard: boolean) => {
      const m = message(image({ mediaKey: Buffer.alloc(32, 1), directPath: '/v/x' }, { caption: 'Old' }))
      const ev = makeEventBuffer(logger as never)
      const captions: string[] = []
      if (guard) keepEditedMedia(ev, (_, caption) => captions.push(caption))
      const got: WAMessage[] = []
      ev.on('messages.upsert', ({ messages }) => void got.push(...messages))
      ev.buffer()
      ev.emit('messages.upsert', { messages: [m], type: 'notify' })
      ev.emit('messages.update', edit(m, 'New'))
      ev.flush()
      return { key: !!got[0].message?.imageMessage?.mediaKey, late: got[0].messageTimestamp !== m.messageTimestamp, captions }
    }
    // The first is what Baileys does by itself. Once that changes, the guard can go.
    expect(collect(false)).toMatchObject({ key: false })
    expect(collect(true)).toEqual({ key: true, late: false, captions: ['New'] })
  })

  it('is the caption shown', async () => {
    const m = message(image(await putOnServers(someBytes(50)), { caption: 'Old' }))
    socket().ev.emit('messages.update', edit(m, 'New'))
    arrive(m)
    await synced(1)
    expect(await only()).toMatchObject({ state: 'ready', caption: 'New' })
  })
})

describe('media WhatsApp no longer has', () => {
  const lost = async (id = 'lost') => {
    const bytes = someBytes(70)
    const file = await putOnServers(bytes)
    expire(file)
    return { bytes, m: message(image(file), { id }) }
  }
  const waiting = () => until(async () => (await items()).some((i) => i.state === 'waiting'))

  it('is asked of the phone, which uploads it again under a new key', async () => {
    const { bytes, m } = await lost()
    arrive(m)
    await waiting()
    expect(socket().asked).toEqual(['lost'])
    answer(m, await putOnServers(bytes))
    await synced(1)
    await until(async () => (await only()).state === 'ready')
    expect((await fileOf(await only()))!.equals(bytes)).toBe(true)
    expect(await only()).not.toHaveProperty('waitingSince')
  })

  it.each([['not found', 'not-on-phone'], ['failed', 'error']] as const)('is unavailable when the phone says “%s”', async (reply, reason) => {
    const { m } = await lost()
    arrive(m)
    await waiting()
    answer(m, reply)
    await until(async () => (await only()).state === 'unavailable')
    expect((await only()).reason).toBe(reason)
  })

  it('is asked for again by later runs, and an answer to an earlier one still counts', async () => {
    const { bytes, m } = await lost()
    arrive(m)
    await waiting()
    const first = socket()
    await until(async () => !(await stateOf()).runId, 10 * MINUTE)
    expect(await stateOf()).toMatchObject({ waiting: 1 })
    expect(first.asked).toHaveLength(1)

    await connect()
    await pass(30 * SECOND)
    expect(socket().asked).toEqual([])
    answer(m, await putOnServers(bytes))
    await until(async () => (await only()).state === 'ready')
  })

  it('is asked for every hour, and given up after a week', async () => {
    arrive((await lost()).m)
    await waiting()
    await until(async () => !(await stateOf()).runId, 10 * MINUTE)
    const { vi } = await import('vitest')
    vi.setSystemTime(START + HOUR + 10 * MINUTE)
    await connect()
    await until(() => socket().asked.length === 1, MINUTE)
    await until(async () => !(await stateOf()).runId, 10 * MINUTE)
    vi.setSystemTime(START + 7 * DAY + HOUR)
    await connect()
    await until(async () => (await only()).state === 'unavailable')
    expect(await only()).toMatchObject({ reason: 'no-answer' })
    expect(socket().asked).toEqual([])
  })

  it('is asked for at once when the phone shows it is online', async () => {
    await change({ watchedAt: new Date(START + 30 * MINUTE).toISOString() })
    arrive((await lost()).m)
    await waiting()
    await pass(6 * MINUTE)
    expect(socket().asked).toHaveLength(1)
    arrive(message({ conversation: 'typed on the phone' }, { fromMe: true }))
    await until(() => socket().asked.length === 2, 30 * SECOND)
  })

  it('is asked for twenty at a time', async () => {
    await change({ watchedAt: new Date(START + 30 * MINUTE).toISOString() })
    const messages = await Promise.all(Array.from({ length: 25 }, async (_, i) => (await lost(`lost-${i}`)).m))
    history(messages)
    await until(async () => (await items()).filter((i) => i.state === 'waiting').length === 25)
    expect(socket().asked).toHaveLength(20)
    await until(() => new Set(socket().asked).size === 25, 5 * MINUTE)
  })
})

describe('copies of the same media', () => {
  it('leave the best one, and delete the files of the other', async () => {
    const [small, large] = [someBytes(50), someBytes(90)]
    arrive(message(image(await putOnServers(small), { width: 100, height: 100 }), { id: 'sd' }))
    await synced(1)
    arrive(message(image(await putOnServers(large), { width: 200, height: 200 }), { id: 'hd', copyOf: { id: 'sd', as: 'HD_IMAGE_DUAL_UPLOAD' } }))
    await until(async () => (await items()).some((i) => i.filesDeleted))
    const all = await items()
    const [hd, sd] = [all.find((i) => i.width === 200)!, all.find((i) => i.width === 100)!]
    expect(sd).toMatchObject({ supersededBy: hd.id, hasThumbnail: false })
    expect(await fileOf(sd)).toBeNull()
    expect((await fileOf(hd))!.equals(large)).toBe(true)
    expect(await indexStore().get(`${alice.id}/chats`, { type: 'json' })).toMatchObject([{ count: 1 }])
  })

  it('leave the worse one when the better one cannot be had', async () => {
    const gone = await putOnServers(someBytes(90))
    const hd = message(image(gone, { width: 200, height: 200 }), { id: 'hd', copyOf: { id: 'sd', as: 'HD_IMAGE_DUAL_UPLOAD' } })
    expire(gone)
    arrive(message(image(await putOnServers(someBytes(50)), { width: 100, height: 100 }), { id: 'sd' }), hd)
    await until(async () => (await items()).some((i) => i.state === 'waiting'))
    await pass(10 * SECOND)
    expect((await items()).every((i) => !i.supersededBy)).toBe(true)
    answer(hd, 'not found')
    await until(async () => (await items()).some((i) => i.supersededBy))
    const kept = (await items()).find((i) => !i.supersededBy)!
    expect(kept).toMatchObject({ width: 100, state: 'ready' })
    expect(await fileOf(kept)).not.toBeNull()
  })

  it('are not made of the pictures of an album', async () => {
    const [a, b] = [await putOnServers(someBytes(50)), await putOnServers(someBytes(60))]
    arrive(message(image(a), { id: 'a' }), message(image(b), { id: 'b', copyOf: { id: 'a', as: 'MEDIA_ALBUM' } }))
    await synced(2)
    await pass(10 * SECOND)
    expect((await items()).every((i) => !i.supersededBy)).toBe(true)
  })
})

it.each(['items/2026-04', 'chats', 'names', 'name-sources'])('writes %s again after storage was down', async (name) => {
  arrive(message(image(await putOnServers(someBytes(50))), { pushName: 'Mum' }))
  let down = 0
  network.beforeStorage = ({ method, store, key }) => {
    if (method === 'PUT' && store === 'whatsapp-index' && key.endsWith(name)) throw new Error(`down ${++down}`)
  }
  await pass(MINUTE)
  expect(down).toBeGreaterThan(0)
  const stored = () => indexStore().get(`${alice.id}/${name}`, { type: 'json' })
  expect(await stored()).toBeNull()
  network.beforeStorage = null
  await until(stored, MINUTE)
  expect((await only()).state).toBe('ready')
  expect(await names()).toEqual({ [MUM]: 'Mum' })
})
