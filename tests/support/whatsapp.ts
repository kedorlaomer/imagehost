// A stand-in for WhatsApp: its servers, which hold encrypted media, and the user's phone.
// Only the connection is made up (fake-socket.ts); encryption, downloads and what the phone
// answers are what Baileys makes of them. Time is made up too: a run lasts minutes, and
// `pass` and `until` let them go by as fast as its work gets done.
import { aesEncryptGCM, getMediaKeys, hkdf, proto, type MediaType, type WAMessage } from 'baileys'
import { createCipheriv, createHash, createHmac, randomBytes } from 'node:crypto'
import { vi } from 'vitest'
import type { WhatsAppItem } from '../../shared/whatsapp'
import { blobAuthState } from '../../netlify/lib/whatsapp/auth'
import { getState, readIndex, stateStore, updateState, waChunkKey, waDataStore, type LinkState } from '../../netlify/lib/whatsapp/store'
import { newRunId, run } from '../../netlify/lib/whatsapp/sync'
import { connecting, sockets, type FakeSocket } from './fake-socket'
import { alice, network, type Person } from './site'

export { connecting, sockets } from './fake-socket'

export const START = Date.parse('2026-04-10T12:00:00Z')
export const SECOND = 1000
export const MINUTE = 60 * SECOND
export const HOUR = 60 * MINUTE
export const DAY = 24 * HOUR

export const MUM = '4915112345678@s.whatsapp.net'
export const GROUP = '123-456@g.us'
export const STATUS = 'status@broadcast'

/** The socket of the newest connection. */
export const socket = (): FakeSocket => sockets.at(-1)!

/** Files on WhatsApp's servers, by path. */
const files = new Map<string, Buffer>()
/** Paths downloads were asked for, in order. */
export const downloads: string[] = []
export const servers = { status: null as number | null }

function serve(url: URL, init?: RequestInit): Response | null {
  if (url.hostname !== 'mmg.whatsapp.net') return null
  downloads.push(url.pathname)
  const bytes = files.get(url.pathname)
  if (servers.status || !bytes) return new Response(null, { status: servers.status ?? 404 })
  const range = /^bytes=(\d+)-(\d*)$/.exec(new Headers(init?.headers).get('range') ?? '')
  if (!range) return new Response(Uint8Array.from(bytes))
  const part = bytes.subarray(Number(range[1]), range[2] ? Number(range[2]) + 1 : undefined)
  return new Response(Uint8Array.from(part), { status: 206 })
}

export interface Uploaded {
  mediaKey?: Buffer
  directPath: string
  fileLength: number
  fileSha256: Buffer
}

/** Puts a file on WhatsApp's servers, encrypted as a phone does it, or plain as in Channels. */
export async function putOnServers(bytes: Uint8Array, type: MediaType = 'image', { plain = false, mediaKey = randomBytes(32) }: { plain?: boolean; mediaKey?: Buffer } = {}): Promise<Uploaded> {
  const directPath = `/v/${randomBytes(8).toString('hex')}`
  const fileSha256 = createHash('sha256').update(bytes).digest()
  if (plain) {
    files.set(directPath, Buffer.from(bytes))
    return { directPath, fileLength: bytes.length, fileSha256 }
  }
  const { cipherKey, iv, macKey } = await getMediaKeys(mediaKey, type)
  const cipher = createCipheriv('aes-256-cbc', cipherKey!, iv)
  const encrypted = Buffer.concat([cipher.update(bytes), cipher.final()])
  const mac = createHmac('sha256', macKey!).update(iv).update(encrypted).digest().subarray(0, 10)
  files.set(directPath, Buffer.concat([encrypted, mac]))
  return { mediaKey, directPath, fileLength: bytes.length, fileSha256 }
}

/** WhatsApp deletes files after a while. */
export const expire = (file: Uploaded) => void files.delete(file.directPath)
export const corrupt = (file: Uploaded) => void (files.get(file.directPath)![0] ^= 1)

let serial = 0

interface MessageOptions {
  id?: string
  chat?: string
  from?: string
  fromMe?: boolean
  at?: number
  pushName?: string
  /** Marks it as another copy of an earlier message's media. */
  copyOf?: { id: string; as: keyof typeof proto.MessageAssociation.AssociationType }
}

/** A message as Baileys hands it over. */
export function message(content: proto.IMessage, options: MessageOptions = {}): WAMessage {
  const { id = `MSG${++serial}`, chat = MUM, from, fromMe = false, at = Date.now(), pushName, copyOf } = options
  const association = copyOf && {
    messageAssociation: { associationType: proto.MessageAssociation.AssociationType[copyOf.as], parentMessageKey: { id: copyOf.id } },
  }
  return {
    key: { remoteJid: chat, fromMe, id, participant: from },
    messageTimestamp: Math.floor(at / 1000),
    pushName,
    message: { ...content, ...(association && { messageContextInfo: association }) },
  } as WAMessage
}

export const image = (file: Partial<Uploaded>, more: proto.Message.IImageMessage = {}): proto.IMessage => ({ imageMessage: { mimetype: 'image/jpeg', ...file, ...more } })
export const video = (file: Partial<Uploaded>, more: proto.Message.IVideoMessage = {}): proto.IMessage => ({ videoMessage: { mimetype: 'video/mp4', ...file, ...more } })
export const audio = (file: Partial<Uploaded>, more: proto.Message.IAudioMessage = {}): proto.IMessage => ({ audioMessage: { mimetype: 'audio/ogg; codecs=opus', ...file, ...more } })

/** Messages arriving while connected. */
export const arrive = (...messages: WAMessage[]) => socket().emit('messages.upsert', { messages, type: 'notify' })
/** A batch of the history the phone sends after pairing. */
export const history = (messages: WAMessage[], more: object = {}) =>
  socket().emit('messaging-history.set', { messages, contacts: [], chats: [], isLatest: true, ...more } as never)

/** The phone's answer to a request to upload a message's media again. */
export function answer(asked: WAMessage, file: Uploaded | 'not found' | 'failed'): void {
  const id = asked.key.id!
  const { ResultType } = proto.MediaRetryNotification
  const content = asked.message!.imageMessage ?? asked.message!.videoMessage!
  const reply = proto.MediaRetryNotification.encode(
    typeof file === 'string'
      ? { stanzaId: id, result: file === 'failed' ? ResultType.GENERAL_ERROR : ResultType.NOT_FOUND }
      : { stanzaId: id, result: ResultType.SUCCESS, directPath: file.directPath, messageSecret: file.mediaKey },
  ).finish()
  const iv = randomBytes(12)
  const key = hkdf(content.mediaKey!, 32, { info: 'WhatsApp Media Retry Notification' })
  socket().emit('messages.media-update', [{ key: asked.key, media: { iv, ciphertext: aesEncryptGCM(reply, key, iv, Buffer.from(id)) } }])
}

export const stateOf = async (person = alice) => (await getState(person.id)).state
export const items = (person = alice): Promise<WhatsAppItem[]> => readIndex(person.id)
export const change = (state: Partial<LinkState>, person = alice) => updateState(person.id, (s) => ({ ...s, ...state }))

/** The stored file of an item, or null. */
export async function fileOf(item: WhatsAppItem, person = alice): Promise<Buffer | null> {
  const parts: Buffer[] = []
  for (let i = 0; ; i++) {
    const chunk = await waDataStore().get(waChunkKey(person.id, item.id, i), { type: 'arrayBuffer' })
    if (!chunk) return parts.length ? Buffer.concat(parts) : null
    parts.push(Buffer.from(chunk))
  }
}

/** Gives somebody a working link, as pairing leaves it behind. */
export async function linked(state: Partial<LinkState> = {}, person: Person = alice): Promise<void> {
  const auth = await blobAuthState(person.id)
  auth.state.creds.me = { id: '491701234567:3@s.whatsapp.net', name: 'Alice' }
  auth.state.creds.account = { details: Buffer.from('x') }
  await auth.saveCreds()
  await stateStore().setJSON(person.id, { phase: 'linked', linkedAt: new Date(START - DAY).toISOString(), copiesChecked: 1, contactsSynced: 1, ...state })
}

interface Run {
  runId: string
  ended: boolean
  promise: Promise<void>
}
let runs: Run[] = []

/** Starts a sync run, without waiting for anything. */
export function startRun(person: Person = alice): Run {
  const handle: Run = { runId: newRunId(), ended: false, promise: Promise.resolve() }
  handle.promise = run({ userId: person.id, runId: handle.runId }).finally(() => (handle.ended = true))
  runs.push(handle)
  return handle
}

/** Starts a run and waits until it is connected. */
export async function connect(person: Person = alice): Promise<Run> {
  const before = sockets.length
  const handle = startRun(person)
  await until(() => sockets.length > before && !!socket().user)
  return handle
}

/** Lets everything finish that isn't waiting for time to pass. */
async function settle(): Promise<void> {
  for (let quiet = 0; quiet < 4; ) {
    await new Promise((resolve) => setImmediate(resolve))
    quiet = network.storageInFlight === 0 ? quiet + 1 : 0
  }
}

/** Lets time go by, in steps short enough for the run to do its work in between. */
export async function pass(ms: number, step = 500): Promise<void> {
  await settle()
  for (let left = ms; left > 0; left -= step) {
    await vi.advanceTimersByTimeAsync(Math.min(step, left))
    await settle()
  }
}

/** Lets time go by until something is the case, for at most `limit`. Returns how long it took. */
export async function until(condition: () => unknown, limit = 2 * MINUTE): Promise<number> {
  const start = Date.now()
  await settle()
  while (!(await condition())) {
    if (Date.now() - start >= limit) throw new Error(`Not the case after ${limit / 1000} s: ${condition}`)
    await pass(500)
  }
  return Date.now() - start
}

/** Waits until every item known to the run is written down as downloaded, or given up on. */
export const synced = (count: number, person = alice) =>
  until(async () => {
    const all = await items(person)
    return all.length === count && all.every((i) => i.state !== 'pending')
  })

export function resetWhatsApp(): void {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: START })
  sockets.length = 0
  downloads.length = 0
  files.clear()
  servers.status = null
  runs = []
  connecting.then = (s) => s.open()
  network.elsewhere = serve
}

/** Ends what a test left running, by taking the lease away. */
export async function endRuns(): Promise<void> {
  network.beforeStorage = null
  if (runs.every((r) => r.ended)) return
  for (const { blobs } of [await stateStore().list()]) for (const { key } of blobs) await updateState(key, (s) => ({ ...s, runId: 'ended' }))
  await until(() => runs.every((r) => r.ended))
}
