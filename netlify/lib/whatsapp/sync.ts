import makeWASocket, {
  Browsers,
  decryptMediaRetryData,
  DisconnectReason,
  downloadHistory,
  encryptMediaRetryRequest,
  fetchLatestWaWebVersion,
  getHistoryMsg,
  getUrlFromDirectPath,

  isJidStatusBroadcast,
  isLidUser,
  proto,
  toNumber,
  type Chat,
  type Contact,
  type WAMessage,
  type WASocket,
} from 'baileys'
import { randomBytes } from 'node:crypto'
import { inflateSync } from 'node:zlib'
import QRCode from 'qrcode'
import {
  chooseCopy,
  copyGroupOf,
  isRetryable,
  STATUS_LIFETIME_MS,
  WAITING_LIMIT_MS,
  type SendRequest,
  type WhatsAppChat,
  type WhatsAppFailure,
  type WhatsAppItem,
} from '../../../shared/whatsapp'
import { blobAuthState, isPaired, type BlobAuthState } from './auth'
import { postToChat } from './outbound'
import { copyOf, decodeMessage, downloadMedia, encodeMessage, inspectEncrypted, isViewOnce, keepEditedMedia, mediaOf, MediaGoneError, readStored, storeThumbnail, type MediaInfo } from './media'
import {
  copiedItemIdFor,
  deleteEverything,
  eachLimited,
  getState,
  stateStore,
  indexStore,
  itemIdFor,
  messageKey,
  messageStore,
  listSends,
  monthOf,
  putSend,
  readIndexed,
  shardKey,
  updateState,
  writeAll,
  waDataPrefix,
  waDataStore,
  deletePrefix,
  type LinkState,
  type StoredMessage,
} from './store'

// One background function run holds a user's WhatsApp connection for up to ~14 minutes.
// While it holds the lease it is the only writer of the user's index, messages and
// media. It stays connected while the tab is open (the browser polls, which renews
// `watchedAt`), while history is still arriving, and while there is media to download;
// otherwise it disconnects so WhatsApp sends notifications to the phone again.

/** Background functions are killed at 15 minutes; leave time to flush and let go. */
const RUN_BUDGET_MS = 13.5 * 60 * 1000
/** A run renews its lease this often; a lease not renewed for LEASE_MS has expired. */
const LEASE_RENEW_MS = 20_000
export const LEASE_MS = 60_000
/** Stay connected this long after the browser last looked. */
const WATCH_GRACE_MS = 90_000
/**
 * Stay connected this long after the last message or history chunk. WhatsApp sends no
 * reliable "history complete" signal; whatever is still to come arrives next time.
 */
const QUIET_MS = 2 * 60 * 1000
/** Pairing: give up after this long without a scan. */
const PAIRING_TIMEOUT_MS = 5 * 60 * 1000
/** Index writes are batched this long. */
const INDEX_FLUSH_MS = 3000
const MAX_ATTEMPTS = 3
const PARALLEL_DOWNLOADS = 3
/** The send queue is looked at this often while connected. */
const SEND_POLL_MS = 2000
/** A post left in `sending` for longer than this is taken up again: its run died mid-send. */
const SEND_STALE_MS = 10 * 60 * 1000
/** Finished posts are kept this long for the browser to read, then dropped. */
const SEND_KEEP_MS = 30 * 60 * 1000
/**
 * Re-upload requests open at once. The phone answers within a second when it's online,
 * so this hardly slows it down then; when it's offline, it keeps a run from sending a
 * request for every waiting item.
 */
const MAX_OPEN_REQUESTS = 20
/**
 * A waiting item is asked again this long after it was last asked. The phone answers
 * within seconds when it is online, so asking often matters more than asking long.
 */
const REASK_MS = 60 * 60 * 1000
/** Stay connected this long after the last request for the phone's answers to come in. */
const ANSWER_GRACE_MS = 2 * 60 * 1000
/** When the phone shows it's online, waiting items asked longer ago than this are asked again at once. */
const REASK_ONLINE_MS = 5 * 60 * 1000
/**
 * Items indexed before copies of the same media were recognized are checked for being
 * one, once per account. Raise this to check them again after the check changes.
 */
const COPY_CHECK_VERSION = 1
/**
 * The names saved in the phone's address book are fetched again from a snapshot, once
 * per account, because push names used to overwrite them. Raise this to fetch them again.
 */
const CONTACTS_SYNC_VERSION = 1
/** The app state collection that holds the address book. */
const CONTACTS_COLLECTION = 'critical_unblock_low'
/** Superseded copies whose files are deleted at a time. */
const PURGE_BATCH = 16
/** Functions have 1 GB; above this, a run logs its memory use. */
const HIGH_MEMORY_BYTES = 700 * 1024 * 1024

/** Baileys' errors are Boom errors, which carry an HTTP-like status code. */
type StatusError = Error & { output?: { statusCode?: number } }

const log = (userId: string, message: string, extra?: unknown) =>
  console.log(`whatsapp ${userId.slice(0, 8)}: ${message}`, extra ?? '')

/** A tiny pino-compatible logger that only lets warnings and errors through. */
function quietLogger(userId: string) {
  const logger = {
    level: 'warn',
    child: () => logger,
    trace: () => {},
    debug: () => {},
    info: () => {},
    warn: (obj: unknown, msg?: string) => log(userId, `baileys warn: ${msg ?? ''}`, obj),
    error: (obj: unknown, msg?: string) => log(userId, `baileys error: ${msg ?? ''}`, obj),
  }
  return logger
}

/**
 * Where a display name comes from. The name the user saved in their address book (or a
 * group's subject) wins over a business's verified name, which wins over the name people
 * give themselves; a name never replaces one from a better source.
 */
const NAME_RANK = { push: 1, business: 2, saved: 3 } as const
type NameSource = keyof typeof NAME_RANK

/** Display name of a JID from what Baileys told us about it, and where it comes from. */
function nameOf(contact: Partial<Contact>): [string | undefined, NameSource] {
  if (contact.name) return [contact.name, 'saved']
  if (contact.verifiedName) return [contact.verifiedName, 'business']
  return [contact.notify, 'push']
}

class Index {
  private shards = new Map<string, Map<string, WhatsAppItem>>()
  private dirty = new Set<string>()
  names: Record<string, string> = {}
  /** Where each name comes from. Names stored before this was kept count as push names. */
  private nameSources: Record<string, NameSource> = {}
  private namesDirty = false
  private chatsDirty = false
  /** Item ids whose media still needs downloading, oldest-known first. */
  readonly queue: string[] = []
  private queued = new Set<string>()
  /** Ids of the other copies of an item's media, by the item id of the first copy. */
  private copies = new Map<string, Set<string>>()
  /** First copies of groups of copies that changed, so which copy to keep may now be told. */
  readonly touched = new Set<string>()
  /** Serializes flushes, so an older write of a shard never lands after a newer one. */
  private flushing = Promise.resolve()

  constructor(private readonly userId: string) {}

  async load(): Promise<void> {
    const store = indexStore()
    const { blobs } = await store.list({ prefix: `${this.userId}/items/` })
    await Promise.all(
      blobs.map(async (b) => {
        const items = ((await store.get(b.key, { type: 'json' })) as WhatsAppItem[] | null) ?? []
        this.shards.set(b.key.slice(b.key.lastIndexOf('/') + 1), new Map(items.map((i) => [i.id, i])))
      }),
    )
    for (const item of this.all()) this.addCopy(item)
    for (const group of this.copies.keys()) this.touched.add(group)
    ;[this.names, this.nameSources] = await Promise.all([
      readIndexed<Record<string, string>>(this.userId, 'names', {}),
      readIndexed<Record<string, NameSource>>(this.userId, 'name-sources', {}),
    ])
    // Newest first: the tab shows those first, and recent media is still on WhatsApp's servers.
    for (const item of [...this.all()].sort((a, b) => b.sentAt.localeCompare(a.sentAt))) {
      if (item.state === 'pending' && !item.supersededBy) this.enqueue(item.id)
    }
  }

  private addCopy(item: WhatsAppItem): void {
    if (!item.alternateOf) return
    let ids = this.copies.get(item.alternateOf)
    if (!ids) this.copies.set(item.alternateOf, (ids = new Set()))
    ids.add(item.id)
  }

  /** Every copy of the item's media that is indexed, the item itself included. */
  copiesOf(item: WhatsAppItem): WhatsAppItem[] {
    const group = copyGroupOf(item)
    return [group, ...(this.copies.get(group) ?? [])].flatMap((id) => this.get(id) ?? [])
  }

  waiting(): WhatsAppItem[] {
    return [...this.all()].filter((i) => i.state === 'waiting' && !i.supersededBy)
  }

  *all(): Iterable<WhatsAppItem> {
    for (const shard of this.shards.values()) yield* shard.values()
  }

  get(id: string, sentAt?: string): WhatsAppItem | undefined {
    if (sentAt) return this.shards.get(monthOf(sentAt))?.get(id)
    for (const shard of this.shards.values()) {
      const item = shard.get(id)
      if (item) return item
    }
  }

  put(item: WhatsAppItem): void {
    const month = monthOf(item.sentAt)
    let shard = this.shards.get(month)
    if (!shard) this.shards.set(month, (shard = new Map()))
    // What is known about copies stays: a download that started before it was known
    // writes back the item as it was then, and being superseded is final.
    const before = shard.get(item.id)
    if (before) {
      const { alternateOf, codec, supersededBy, filesDeleted } = before
      item = { ...item, alternateOf: item.alternateOf ?? alternateOf, codec: item.codec ?? codec }
      if (supersededBy) item = { ...item, supersededBy, filesDeleted: item.filesDeleted ?? filesDeleted }
      if (item.filesDeleted) item = { ...item, hasThumbnail: false }
    }
    shard.set(item.id, item)
    this.addCopy(item)
    if (item.alternateOf || this.copies.has(item.id)) this.touched.add(copyGroupOf(item))
    this.dirty.add(month)
  }

  enqueue(id: string, first = false): void {
    if (this.queued.has(id)) return
    this.queued.add(id)
    if (first) this.queue.unshift(id)
    else this.queue.push(id)
  }

  dequeue(): string | undefined {
    const id = this.queue.shift()
    if (id) this.queued.delete(id)
    return id
  }

  setName(jid: string | null | undefined, name: string | null | undefined, source: NameSource): void {
    if (!jid || !name) return
    if (NAME_RANK[source] < NAME_RANK[this.nameSources[jid] ?? 'push']) return
    if (this.names[jid] === name && this.nameSources[jid] === source) return
    this.names[jid] = name
    this.nameSources[jid] = source
    this.namesDirty = true
  }

  /** Names a contact under each of its JIDs, since chats may address it by either. */
  setContactName(contact: Partial<Contact>): void {
    const [name, source] = nameOf(contact)
    for (const jid of new Set([contact.id, contact.lid, contact.phoneNumber])) this.setName(jid, name, source)
  }

  get pending(): number {
    let count = 0
    for (const item of this.all()) if (item.state === 'pending' && !item.supersededBy) count++
    return count
  }

  get waitingCount(): number {
    let count = 0
    for (const item of this.all()) if (item.state === 'waiting' && !item.supersededBy) count++
    return count
  }

  flush(): Promise<void> {
    const next = this.flushing.then(() => this.write())
    this.flushing = next.catch(() => {})
    return next
  }

  private async write(): Promise<void> {
    const store = indexStore()
    const months = [...this.dirty]
    this.dirty.clear()
    if (months.length > 0) this.chatsDirty = true
    await writeAll(
      months,
      (m) => store.setJSON(shardKey(this.userId, m), [...this.shards.get(m)!.values()]),
      (m) => this.dirty.add(m),
    )
    if (this.chatsDirty) {
      this.chatsDirty = false
      await writeAll([this.chats()], (chats) => store.setJSON(`${this.userId}/chats`, chats), () => (this.chatsDirty = true))
    }
    if (this.namesDirty) {
      this.namesDirty = false
      const names = { names: this.names, 'name-sources': this.nameSources }
      await writeAll(
        Object.entries(names),
        ([name, value]) => store.setJSON(`${this.userId}/${name}`, value),
        () => (this.namesDirty = true),
      )
    }
  }

  private chats(): WhatsAppChat[] {
    const chats = new Map<string, WhatsAppChat>()
    // Copies of the same media count once.
    const counted = new Set<string>()
    for (const item of this.all()) {
      if (item.isStatus || item.supersededBy) continue
      const chat = chats.get(item.chat) ?? { jid: item.chat, name: '', count: 0, latest: item.sentAt }
      if (!counted.has(copyGroupOf(item))) chat.count++
      counted.add(copyGroupOf(item))
      if (item.sentAt > chat.latest) chat.latest = item.sentAt
      chats.set(item.chat, chat)
    }
    return [...chats.values()].sort((a, b) => b.latest.localeCompare(a.latest))
  }
}

export interface RunOptions {
  userId: string
  runId: string
}

/**
 * Takes the lease for `userId` if no live run holds it. Returns false if another run
 * does, in which case this one has nothing to do.
 */
async function takeLease({ userId, runId }: RunOptions): Promise<LinkState | null> {
  let taken = false
  const state = await updateState(userId, (state) => {
    taken = false
    if (state.phase === 'unlinked') return null
    if (state.runId && state.runId !== runId && state.leaseUntil && Date.parse(state.leaseUntil) > Date.now()) return null
    taken = true
    return { ...state, runId, leaseUntil: new Date(Date.now() + LEASE_MS).toISOString() }
  })
  return taken ? state : null
}

/** Changes the state if this run still holds the lease. Returns false if it lost it. */
async function ifHolding(userId: string, runId: string, change: (state: LinkState) => LinkState): Promise<boolean> {
  let holding = false
  await updateState(userId, (state) => {
    holding = state.runId === runId
    return holding ? change(state) : null
  })
  return holding
}

export async function run(options: RunOptions): Promise<void> {
  const { userId, runId } = options
  const started = Date.now()
  const initial = await takeLease(options)
  if (!initial) return log(userId, 'another run holds the connection')

  if (initial.phase === 'unlinking') {
    await unlink(userId)
    return
  }
  if (initial.phase === 'logged-out') {
    await ifHolding(userId, runId, ({ runId: _, leaseUntil: __, triggeredAt: ___, ...rest }) => rest)
    return
  }

  const pairing = initial.phase === 'pairing'
  const index = new Index(userId)
  await index.load()
  const auth = await blobAuthState(userId)
  if (!pairing && !isPaired(auth.state.creds)) {
    // Linked, but the session is gone: only pairing again helps.
    log(userId, 'no usable session, marking as logged out')
    await ifHolding(userId, runId, ({ runId: _, leaseUntil: __, triggeredAt: ___, ...s }) => ({ ...s, phase: s.phase === 'unlinking' ? s.phase : 'logged-out' }))
    return
  }
  const { version } = await fetchLatestWaWebVersion()

  let sock: WASocket | undefined
  let closed: { reason: number | undefined; error?: Error } | undefined
  let lastNews = Date.now()
  let pairingCodeRequested = false
  let lost = false
  const done = new AbortController()
  /** Captions edited during this run, by message id; the message may come after its edit. */
  const editedCaptions = new Map<string, string>()

  const finish = (why: string) => {
    if (!done.signal.aborted) log(userId, `finishing: ${why}`)
    done.abort()
  }

  // Reconnects are part of normal operation: WhatsApp asks for a restart right after
  // pairing (515), and drops connections now and then.
  const connect = () => {
    closed = undefined
    sock = makeWASocket({
      version,
      auth: auth.state,
      logger: quietLogger(userId),
      // A desktop client, so WhatsApp offers the full history rather than the last few
      // months. WhatsApp currently refuses the macOS desktop identity at registration.
      browser: Browsers.windows('Desktop'),
      syncFullHistory: true,
      shouldSyncHistoryMessage: () => true,
      // Not marking the device as online keeps the phone's notifications going.
      markOnlineOnConnect: false,
      generateHighQualityLinkPreview: false,
      getMessage: async () => undefined,
    })
    const ev = sock.ev
    keepEditedMedia(ev, (messageId, caption) => editedCaptions.set(messageId, caption))

    ev.on('creds.update', () => void auth.saveCreds().catch((e) => log(userId, 'saving credentials failed', e)))

    ev.on('connection.update', async (update) => {
      const { connection, qr, lastDisconnect } = update
      try {
        if (qr && pairing) {
          if (initial.phoneNumber && !pairingCodeRequested) {
            pairingCodeRequested = true
            const code = await sock!.requestPairingCode(initial.phoneNumber)
            await ifHolding(userId, runId, (s) => ({ ...s, pairingCode: code, qr: undefined, error: undefined }))
          } else if (!initial.phoneNumber) {
            const svg = await QRCode.toString(qr, { type: 'svg', margin: 1 })
            await ifHolding(userId, runId, (s) => ({ ...s, qr: svg, error: undefined }))
          }
        }
        if (connection === 'open') {
          lastNews = Date.now()
          const me = sock!.user ? { id: sock!.user.id, name: sock!.user.name ?? undefined } : undefined
          await ifHolding(userId, runId, (s) => ({
            ...s,
            phase: 'linked',
            me: me ?? s.me,
            linkedAt: s.linkedAt ?? new Date().toISOString(),
            qr: undefined,
            pairingCode: undefined,
            phoneNumber: undefined,
            error: undefined,
          }))
          log(userId, 'connected')
          void mapWaiting().catch((e) => log(userId, 'reading waiting items failed', e))
          void requestStatusHistory().catch((e) => log(userId, 'status history request failed', e))
          void resyncContacts().catch((e) => log(userId, 'contact resync failed', e))
        }
        if (connection === 'close') {
          const reason = (lastDisconnect?.error as StatusError | undefined)?.output?.statusCode
          closed = { reason, error: lastDisconnect?.error }
          log(userId, `connection closed (${reason})`)
        }
      } catch (e) {
        log(userId, 'connection update failed', e)
      }
    })

    ev.on('messaging-history.set', ({ messages, contacts, chats, progress }) => {
      lastNews = Date.now()
      for (const c of contacts) index.setContactName(c)
      for (const c of chats as Chat[]) index.setName(c.id, c.name, 'saved')
      void addMessages(messages)
      if (typeof progress === 'number') {
        void ifHolding(userId, runId, (s) => ({ ...s, historyProgress: progress, historyAt: new Date().toISOString() })).catch(() => {})
      }
    })
    ev.on('contacts.upsert', (contacts) => contacts.forEach((c) => index.setContactName(c)))
    ev.on('contacts.update', (contacts) => contacts.forEach((c) => index.setContactName(c)))
    ev.on('chats.upsert', (chats) => chats.forEach((c) => index.setName(c.id, c.name, 'saved')))
    ev.on('groups.upsert', (groups) => groups.forEach((g) => index.setName(g.id, g.subject, 'saved')))
    ev.on('groups.update', (groups) => groups.forEach((g) => index.setName(g.id, g.subject, 'saved')))
    ev.on('messages.upsert', ({ messages, type }) => {
      lastNews = Date.now()
      // Something sent from the user's phone just now: it's online, so ask it again for
      // whatever is waiting.
      if (type === 'notify' && messages.some((m) => m.key?.fromMe)) phoneOnline('sent a message')
      for (const message of messages) onAnswer(message)
      // Baileys also passes on what the phone sent again as if it had just arrived. That has
      // been taken from the answer, and may address the chat differently, which would make
      // another item of it.
      void addMessages(messages.filter((m) => !resent.has(m.key?.id ?? '')))
      for (const message of messages) void addStatusHistory(message).catch((e) => log(userId, 'reading status history failed', e))
    })
    ev.on('messages.media-update', (updates) => {
      for (const update of updates) void onReupload(update).catch((e) => log(userId, 'handling a re-upload failed', e))
    })
    ev.on('messages.update', (updates) => {
      for (const { key, update } of updates) {
        // A status deleted by whoever posted it: keep the copy, but mark it.
        if (update.messageStubType === proto.WebMessageInfo.StubType.REVOKE && key.remoteJid && isJidStatusBroadcast(key.remoteJid)) {
          void itemIdFor(key.remoteJid, !!key.fromMe, key.id!, key.participant).then((id) => {
            const item = index.get(id)
            if (item) index.put({ ...item, revoked: true })
          })
        }
      }
    })
  }

  // Messages arrive in bursts of thousands during a history sync. Each media message
  // becomes an index entry plus a StoredMessage blob with what's needed to download it.
  let adding = Promise.resolve()
  const addMessages = (all: WAMessage[]) => {
    // Only media messages are kept until their turn comes, so a backlog of history holds
    // a fraction of each batch rather than all of it.
    const messages = all.filter((message) => mediaOf(message.message))
    if (messages.length === 0) return adding
    adding = adding.then(() =>
      eachLimited(messages, (message) => addMessage(message).catch((e) => log(userId, 'could not index a message', e))),
    )
    return adding
  }

  const addMessage = async (message: WAMessage) => {
    const { key } = message
    if (!key?.remoteJid || !key.id) return
    const info = mediaOf(message.message)
    if (!info) return
    const isStatus = isJidStatusBroadcast(key.remoteJid)
    // The user's own statuses are left out.
    if (isStatus && key.fromMe) return
    const sentMs = toNumber(message.messageTimestamp) * 1000 || Date.now()
    const id = await itemIdFor(key.remoteJid, !!key.fromMe, key.id, key.participant)
    const sentAt = new Date(sentMs).toISOString()
    const known = index.get(id, sentAt)
    if (known) {
      // It came without its key before; this copy may have it.
      if (known.reason === 'no-key' && info.content.mediaKey) await complete(known, message)
      return
    }
    // The first copy came the same way, so its id was made with the same sender, or none.
    const copy = await copyFor(message, id, [key.participant])
    // History sync puts a group message's sender next to the key rather than in it. The
    // phone needs it to find the message when asked for a re-upload. Filled in after the
    // id is made, so the id stays what it has always been.
    if (!key.participant && message.participant && !key.fromMe) key.participant = message.participant

    // Newer chats address people by LID; the phone-number JID, where WhatsApp gives it,
    // is what contact names are known by.
    const chat = (isLidUser(key.remoteJid) && key.remoteJidAlt) || key.remoteJid
    const participant = key.participant ? (isLidUser(key.participant) && key.participantAlt) || key.participant : undefined
    const sender = key.fromMe ? undefined : (participant ?? chat)
    if (sender && message.pushName) index.setName(sender, message.pushName, 'push')
    const content = info.content as proto.Message.IImageMessage & proto.Message.IVideoMessage
    const item: WhatsAppItem = {
      id,
      chat,
      sender,
      fromMe: !!key.fromMe,
      isStatus,
      sentAt,
      kind: info.kind,
      type: (content.mimetype ?? defaultType(info.kind)).split(';')[0].trim(),
      size: Number(content.fileLength ?? 0),
      state: 'pending',
      hasThumbnail: false,
      width: content.width ?? undefined,
      height: content.height ?? undefined,
      duration: content.seconds ?? undefined,
      caption: (editedCaptions.get(key.id) ?? content.caption) || undefined,
      voice: info.voice || undefined,
      ...copy,
    }
    // Claimed in the index first, so a duplicate in the same burst is skipped.
    index.put(item)
    const stored: StoredMessage = { message: encodeMessage(message), attempts: 0 }
    await messageStore().setJSON(messageKey(userId, id), stored)
    // Live messages go first: their media is the most likely to still be on the servers.
    index.enqueue(id, Date.now() - sentMs < STATUS_LIFETIME_MS)
  }

  /** Downloads an item whose message came without a key, now that a copy of the message has it. */
  const complete = async (item: WhatsAppItem, message: WAMessage) => {
    const stored = (await messageStore().get(messageKey(userId, item.id), { type: 'json' })) as StoredMessage | null
    if (!stored) return
    // Only the content is taken: the phone may address the chat differently in the key.
    const whole = { ...decodeMessage(stored.message), message: message.message } as WAMessage
    await messageStore().setJSON(messageKey(userId, item.id), { message: encodeMessage(whole), attempts: 0, requested: stored.requested } satisfies StoredMessage)
    open.delete(item.id)
    askedAt.delete(item.id)
    const content = mediaOf(message.message)!.content as proto.Message.IImageMessage & proto.Message.IVideoMessage
    index.put({
      ...item,
      ...(await copyFor(whole, item.id, [whole.key.participant, undefined])),
      state: 'pending',
      reason: undefined,
      waitingSince: undefined,
      // What came without a key came without these too. The caption it had is the edited one.
      type: content.mimetype?.split(';')[0].trim() || item.type,
      size: Number(content.fileLength ?? 0) || item.size,
      width: content.width || item.width,
      height: content.height || item.height,
      duration: content.seconds || item.duration,
      caption: item.caption ?? (content.caption || undefined),
    })
    index.enqueue(item.id, true)
  }

  /** Requests to send a message again, by request id, with the item and when that was recorded. */
  const resendRequests = new Map<string, { id: string; recorded: Promise<unknown> }>()
  /** Ids of the messages the phone sent again during this run. */
  const resent = new Set<string>()

  /** Takes the phone's answer to a request for a message that came without a key, if `message` is one. */
  const onAnswer = (message: WAMessage) => {
    const response = message.message?.protocolMessage?.peerDataOperationRequestResponseMessage
    if (!response || !message.key?.fromMe) return
    const request = resendRequests.get(response.stanzaId ?? '')
    if (!request) return
    resendRequests.delete(response.stanzaId!)
    const results = response.peerDataOperationResult ?? []
    const bytes = results.find((r) => r.placeholderMessageResendResponse?.webMessageInfoBytes?.length)?.placeholderMessageResendResponse!.webMessageInfoBytes
    const answer = bytes ? (proto.WebMessageInfo.decode(bytes) as WAMessage) : undefined
    if (answer?.key?.id) resent.add(answer.key.id)
    const codes = results.map((r) => proto.MediaRetryNotification.ResultType[r.mediaUploadResult ?? -1] ?? 'no result').join(', ')
    void onResent(request, answer, codes || 'no result').catch((e) => log(userId, 'handling a resent message failed', e))
  }

  const onResent = async ({ id, recorded }: { id: string; recorded: Promise<unknown> }, message: WAMessage | undefined, codes: string) => {
    await recorded
    const item = index.get(id)
    // Another answer, or the message itself, may have come first.
    if (item?.state !== 'waiting' || item.reason !== 'no-key') return
    const hasKey = !!mediaOf(message?.message)?.content.mediaKey
    log(userId, `the phone ${message ? `sent the message of ${id} again, ${hasKey ? 'with' : 'without'} a key` : `did not send the message of ${id}`} (${codes})`)
    if (message && (hasKey || (mediaOf(message.message) && isViewOnce(message.message)))) return complete(item, message)
    open.delete(id)
    askedAt.delete(id)
    const stored = (await messageStore().get(messageKey(userId, id), { type: 'json' })) as StoredMessage | null
    if (stored) await giveUp(id, { ...stored, attempts: MAX_ATTEMPTS }, new MediaGoneError(`The phone gave no media key (${codes})`, 'no-key'))
  }

  /**
   * What makes the message with item id `id` another copy of an earlier message's media,
   * if it is one: that message's item id, made with the first of `participants` that
   * gives an indexed item, and the copy's codec.
   */
  const copyFor = async (
    message: WAMessage,
    id: string,
    participants: (string | null | undefined)[],
  ): Promise<Pick<WhatsAppItem, 'alternateOf' | 'codec'>> => {
    const copy = copyOf(message.message)
    const { key } = message
    if (!copy || !key?.remoteJid) return {}
    const alternateOf = await copiedItemIdFor(key.remoteJid, !!key.fromMe, copy.messageId, participants, (i) => !!index.get(i))
    return alternateOf === id ? {} : { alternateOf, codec: copy.codec }
  }

  // Items indexed before copies were recognized: each is read once and marked if it is a
  // copy. Superseded copies are then settled like new ones, files deleted included.
  const checkCopies = async () => {
    const unchecked = [...index.all()].filter((item) => !item.alternateOf)
    let found = 0
    await eachLimited(unchecked, async (item) => {
      const stored = (await messageStore().get(messageKey(userId, item.id), { type: 'json' })) as StoredMessage | null
      if (!stored) return
      // The stored key has the sender filled in even where the id was made without it.
      const message = decodeMessage(stored.message)
      const copy = await copyFor(message, item.id, [message.key?.participant, undefined])
      if (!copy.alternateOf) return
      // Re-read: a download may have changed the item meanwhile.
      const current = index.get(item.id)
      if (!current) return
      index.put({ ...current, ...copy })
      found++
    })
    log(userId, `copy check: ${found} of ${unchecked.length} item(s) are copies of another`)
    await ifHolding(userId, runId, (s) => ({ ...s, copiesChecked: COPY_CHECK_VERSION }))
  }

  /** Items being downloaded right now. */
  const downloading = new Set<string>()
  /** Superseded items whose files are still to be deleted. */
  const purgeQueue = [...index.all()].filter((item) => item.supersededBy && !item.filesDeleted).map((item) => item.id)

  /**
   * Keeps the best copy of the media `item` is a copy of, once that can be told, and
   * supersedes the others: they are hidden, not downloaded, and their files deleted.
   * Gallery copies made of them are the user's and stay. Returns the kept copy.
   */
  const settle = async (item: WhatsAppItem): Promise<WhatsAppItem | null> => {
    const copies = index.copiesOf(item).filter((copy) => !copy.supersededBy)
    if (copies.length < 2) return null
    const kept = chooseCopy(copies)
    if (!kept) return null
    for (const copy of copies) {
      if (copy.id === kept.id) continue
      index.put({ ...copy, supersededBy: kept.id })
      purgeQueue.push(copy.id)
      log(userId, `${copy.id} is another copy of ${kept.id}, which is better; keeping only that`)
    }
    return kept
  }

  // Deletes the files of superseded items, but not while one is still being downloaded.
  const purger = async () => {
    while (!done.signal.aborted) {
      const ids = purgeQueue.filter((id) => !downloading.has(id)).slice(0, PURGE_BATCH)
      if (ids.length === 0) {
        await sleep(1000, done.signal)
        continue
      }
      for (const id of ids) purgeQueue.splice(purgeQueue.indexOf(id), 1)
      await eachLimited(ids, async (id) => {
        await deletePrefix(waDataStore(), waDataPrefix(userId, id))
        const item = index.get(id)
        if (item) index.put({ ...item, hasThumbnail: false, filesDeleted: true })
      }).catch((e) => log(userId, 'deleting files of superseded copies failed', e))
    }
  }

  const settleTouched = async () => {
    const groups = [...index.touched]
    index.touched.clear()
    for (const group of groups) {
      const item = index.get(group) ?? [...index.all()].find((i) => i.alternateOf === group)
      if (item) await settle(item).catch((e) => log(userId, `settling the copies of ${group} failed`, e))
    }
  }

  // Statuses come in history batches too, but Baileys drops a batch's `statusV3Messages`:
  // the statuses up at pairing (INITIAL_STATUS_V3) and, possibly, those sent in answer to
  // an on-demand request. Those batches are small, so they are fetched again and read here.
  const addStatusHistory = async (message: WAMessage) => {
    // The phone's answer to a request it can't or won't serve comes as a response message.
    const response = message.message?.protocolMessage?.peerDataOperationRequestResponseMessage
    if (response) {
      const types = (response.peerDataOperationResult ?? []).map((r) => Object.keys(r).filter((k) => r[k as keyof typeof r] != null).join('+'))
      log(userId, `phone answered request ${response.stanzaId}: ${types.join(', ') || 'empty'}`)
    }
    const notification = message.message && getHistoryMsg(message.message)
    if (!notification) return
    const type = proto.HistorySync.HistorySyncType[notification.syncType ?? -1] ?? notification.syncType
    if (notification.syncType !== proto.HistorySync.HistorySyncType.INITIAL_STATUS_V3 && notification.syncType !== proto.HistorySync.HistorySyncType.ON_DEMAND) return
    const history = notification.initialHistBootstrapInlinePayload?.length
      ? proto.HistorySync.decode(inflateSync(notification.initialHistBootstrapInlinePayload))
      : await downloadHistory(notification, {})
    const chats = history.conversations.map((c) => `${c.id?.split('@')[1]}:${c.messages?.length ?? 0}`)
    log(userId, `history batch ${type}: ${history.statusV3Messages.length} statuses, conversations ${chats.join(' ') || 'none'}`)
    await addMessages(history.statusV3Messages as WAMessage[])
  }

  // Baileys syncs app state incrementally after the first connect, so address book names
  // the phone sent before they took precedence over push names are only had again from a
  // snapshot. Forgetting the collection's version makes the next sync ask for one.
  let contactsResynced = false
  const resyncContacts = async () => {
    if (contactsResynced || pairing || (initial.contactsSynced ?? 0) >= CONTACTS_SYNC_VERSION) return
    contactsResynced = true
    await auth.state.keys.set({ 'app-state-sync-version': { [CONTACTS_COLLECTION]: null } })
    await sock!.resyncAppState([CONTACTS_COLLECTION], false)
    // Failures are only logged by Baileys; a version means the snapshot came. Without one,
    // the next sync asks for a snapshot by itself.
    const { [CONTACTS_COLLECTION]: synced } = await auth.state.keys.get('app-state-sync-version', [CONTACTS_COLLECTION])
    if (!synced?.version) return log(userId, 'contact resync: no snapshot received')
    log(userId, `contact resync: address book at version ${synced.version}`)
    await ifHolding(userId, runId, (s) => ({ ...s, contactsSynced: CONTACTS_SYNC_VERSION }))
  }

  // Asks the phone for statuses older than the oldest one stored, if the state asks for it.
  let statusHistoryRequested = false
  const requestStatusHistory = async () => {
    if (statusHistoryRequested || !(await getState(userId)).state.requestStatusHistory) return
    statusHistoryRequested = true
    await ifHolding(userId, runId, ({ requestStatusHistory: _, ...s }) => s)
    const oldest = [...index.all()].filter((i) => i.isStatus).sort((a, b) => a.sentAt.localeCompare(b.sentAt))[0]
    const stored = oldest && ((await messageStore().get(messageKey(userId, oldest.id), { type: 'json' })) as StoredMessage | null)
    if (!stored) return log(userId, 'status history: no stored status to start from')
    const anchor = decodeMessage(stored.message)
    const requestId = await sock!.fetchMessageHistory(50, anchor.key, Date.parse(oldest.sentAt))
    log(userId, `status history: asked the phone for statuses before ${oldest.sentAt} (request ${requestId})`)
  }

  // Re-upload requests: WhatsApp no longer has the file, so the phone is asked to upload
  // it again. The phone answers with a notification matched by message id, which may
  // come at once, minutes later, or (if the phone was offline) at a later connect. So an
  // item waits in state `waiting`, its request is remembered in its StoredMessage, and
  // it is asked again hourly, and at once whenever the phone shows it is online, for a
  // week. Answers are matched against every waiting item, not just this run's requests.
  // A message that came without its media key can't be asked for that way, as the answer is
  // encrypted with the key. Once the user asks for it again, the phone is asked to send the
  // message itself again, and the item waits in the same way, with reason `no-key`.
  /** This run's requests still unanswered, by item id, with when they were sent. */
  const open = new Map<string, number>()
  /** When each waiting item was last asked, from its StoredMessage; unasked ones are absent. */
  const askedAt = new Map<string, number>()
  /** Message id → item id of waiting items, filled from the index and as requests go out. */
  const waitingByMessage = new Map<string, string>()
  let lastAsked = 0

  const askForReupload = async (id: string, message: WAMessage, stored: StoredMessage) => {
    const key = message.key!
    const { mediaKey } = mediaOf(message.message)!.content
    const now = Date.now()
    let requestId: string | undefined
    open.set(id, now)
    if (mediaKey) waitingByMessage.set(key.id!, id)
    try {
      log(userId, `asking the phone to ${mediaKey ? 're-upload' : 'send the message of'} ${id}${mediaKey ? '' : ' again'}`)
      if (mediaKey) await sock!.sendNode(encryptMediaRetryRequest(key, mediaKey, sock!.authState.creds.me!.id))
      else {
        // Not Baileys' requestPlaceholderResend, which waits 2 s before each request.
        requestId = await sock!.sendPeerDataOperationMessage({
          placeholderMessageResendRequest: [{ messageKey: { remoteJid: key.remoteJid, fromMe: key.fromMe, id: key.id, participant: key.participant } }],
          peerDataOperationRequestType: proto.Message.PeerDataOperationRequestType.PLACEHOLDER_MESSAGE_RESEND,
        })
      }
    } catch (e) {
      open.delete(id)
      throw e
    }
    lastAsked = now
    askedAt.set(id, now)
    const recorded = messageStore().setJSON(messageKey(userId, id), { ...stored, requestId, askedAt: new Date(now).toISOString() })
    if (requestId) resendRequests.set(requestId, { id, recorded })
    const item = index.get(id)
    if (item && item.state !== 'waiting') index.put({ ...item, state: 'waiting', waitingSince: item.waitingSince ?? new Date(now).toISOString(), reason: mediaKey ? undefined : 'no-key' })
    await recorded
  }

  const onReupload = async ({ key, media, error }: { key: { id?: string | null }; media?: { ciphertext: Uint8Array; iv: Uint8Array }; error?: Error }) => {
    const id = key.id ? waitingByMessage.get(key.id) : undefined
    if (!id) return
    waitingByMessage.delete(key.id!)
    open.delete(id)
    askedAt.delete(id)
    lastNews = Date.now()
    phoneOnline('answered a re-upload request')
    const stored = (await messageStore().get(messageKey(userId, id), { type: 'json' })) as StoredMessage | null
    const item = index.get(id)
    if (!stored || !item) return
    const message = decodeMessage(stored.message)
    const content = mediaOf(message.message)!.content
    try {
      // An error answer with 404 is the phone saying it doesn't have the file.
      if (error) throw (error as StatusError).output?.statusCode === 404 ? new MediaGoneError("The phone doesn't have it", 'not-on-phone') : error
      if (!media) throw new Error('Empty answer')
      const answer = decryptMediaRetryData(media, content.mediaKey!, key.id!)
      if (answer.result === proto.MediaRetryNotification.ResultType.NOT_FOUND) throw new MediaGoneError("The phone doesn't have it", 'not-on-phone')
      if (answer.result !== proto.MediaRetryNotification.ResultType.SUCCESS) {
        throw new MediaGoneError(`The phone couldn't upload it (${proto.MediaRetryNotification.ResultType[answer.result!] ?? answer.result})`)
      }
      if (!answer.directPath) throw new Error('The phone answered without a location')
      // The phone encrypts the new copy under a new key, which comes with the answer.
      const newKey = answer.messageSecret?.length ? Buffer.from(answer.messageSecret).toString('base64') : undefined
      const asked = stored.askedAt ? ` ${Math.round((Date.now() - Date.parse(stored.askedAt)) / 1000)} s after asking` : ''
      log(userId, `the phone re-uploaded ${id}${asked}${newKey ? ', with a new key' : ''}`)
      content.directPath = answer.directPath
      content.url = getUrlFromDirectPath(answer.directPath)
      await messageStore().setJSON(messageKey(userId, id), { ...stored, message: encodeMessage(message), reuploaded: true, reuploadKey: newKey, askedAt: undefined })
      // Straight to the front: the new location is fresh.
      index.put({ ...item, state: 'pending', waitingSince: undefined })
      index.enqueue(id, true)
    } catch (e) {
      // "Not found" is the phone's last word on it.
      const final = (e as Error)?.message?.startsWith("The phone doesn't")
      await giveUp(id, final ? { ...stored, attempts: MAX_ATTEMPTS } : stored, e)
    }
  }

  /** Records a failed download; the item is retried until it is clearly gone or out of attempts. */
  const giveUp = async (id: string, stored: StoredMessage, e: unknown) => {
    const item = index.get(id)
    if (!item) return
    const attempts = stored.attempts + 1
    const gone = e instanceof MediaGoneError || (e as StatusError)?.output?.statusCode === 404
    log(userId, `download of ${id} failed (attempt ${attempts})`, (e as Error)?.message)
    await messageStore().setJSON(messageKey(userId, id), { ...stored, attempts, askedAt: undefined, error: (e as Error)?.message })
    if (gone || attempts >= MAX_ATTEMPTS) {
      const info = mediaOf(decodeMessage(stored.message).message)
      const hasThumbnail = info ? await storeThumbnail(userId, id, info).catch(() => false) : item.hasThumbnail
      const reason: WhatsAppFailure = e instanceof MediaGoneError ? e.reason : 'error'
      index.put({ ...item, state: gone ? 'unavailable' : 'failed', hasThumbnail, reason, waitingSince: undefined })
    } else {
      index.enqueue(id)
    }
  }

  /**
   * Asks the phone again for waiting items last asked longer than `after` ago, least
   * recently asked first, while fewer than MAX_OPEN_REQUESTS are open; gives up on those
   * waiting for a week.
   */
  const reask = async (after: number) => {
    if (!sock || closed) return
    const now = Date.now()
    // Requests unanswered for a while are presumed lost; the item stays waiting.
    for (const [id, sent] of open) if (now - sent > ANSWER_GRACE_MS) open.delete(id)
    const due = index
      .waiting()
      .filter((item) => !open.has(item.id) && now - (askedAt.get(item.id) ?? 0) >= after)
      .sort((a, b) => (askedAt.get(a.id) ?? 0) - (askedAt.get(b.id) ?? 0))
    for (const item of due) {
      if (open.size >= MAX_OPEN_REQUESTS || closed) break
      const stored = (await messageStore().get(messageKey(userId, item.id), { type: 'json' })) as StoredMessage | null
      if (!stored) continue
      if (item.waitingSince && now - Date.parse(item.waitingSince) > WAITING_LIMIT_MS) {
        await giveUp(item.id, { ...stored, attempts: MAX_ATTEMPTS }, new MediaGoneError('The phone did not answer for a week', item.reason === 'no-key' ? 'no-key' : 'no-answer'))
        continue
      }
      const message = decodeMessage(stored.message)
      if (message.key && !message.key.participant && message.participant && !message.key.fromMe) message.key.participant = message.participant
      await askForReupload(item.id, message, stored).catch((e) => log(userId, `asking again for ${item.id} failed`, (e as Error)?.message))
    }
  }

  // Answers may arrive for requests made by earlier runs, so every waiting item's message
  // id is known before they come in.
  const mapWaiting = async () => {
    const waiting = index.waiting()
    await eachLimited(waiting, async (item) => {
      const stored = (await messageStore().get(messageKey(userId, item.id), { type: 'json' })) as StoredMessage | null
      const messageId = stored && decodeMessage(stored.message).key?.id
      if (messageId) waitingByMessage.set(messageId, item.id)
      if (stored?.requestId) resendRequests.set(stored.requestId, { id: item.id, recorded: Promise.resolve() })
      if (stored?.askedAt) askedAt.set(item.id, Date.parse(stored.askedAt))
    })
    waitingMapped = true
    if (waiting.length) log(userId, `${waiting.length} item(s) waiting for the phone`)
  }

  let waitingMapped = false
  let reaskSoon = false
  /** The phone is online: waiting items not asked in the last few minutes are asked at once. */
  function phoneOnline(why: string) {
    if (reaskSoon || index.waitingCount === 0) return
    log(userId, `the phone ${why}; asking again for what's waiting`)
    reaskSoon = true
  }

  /**
   * Downloads an item, from the phone's re-uploaded copy if there is one. That copy is
   * under the key the phone sent with it; the message's own key is tried as well, since
   * which one applies has only been seen, not documented.
   */
  const downloadReuploaded = async (id: string, info: MediaInfo, stored: StoredMessage) => {
    if (!stored.reuploadKey) return downloadMedia(userId, id, info)
    const withNewKey = { ...info, content: { ...info.content, mediaKey: Buffer.from(stored.reuploadKey, 'base64') } }
    try {
      return await downloadMedia(userId, id, withNewKey)
    } catch (e) {
      if (!/MAC/.test((e as Error)?.message ?? '')) throw e
      log(userId, `re-uploaded ${id} doesn't open with the new key; trying the message's own`)
      await deletePrefix(waDataStore(), waDataPrefix(userId, id))
      return downloadMedia(userId, id, info)
    }
  }

  // Downloads media from the queue, PARALLEL_DOWNLOADS at a time.
  const downloadOne = async (id: string) => {
    const item = index.get(id)
    if (!item || item.supersededBy || (item.state !== 'pending' && item.state !== 'failed')) return
    // A better copy that is already here makes this one unneeded.
    const kept = await settle(item)
    if ((kept && kept.id !== id) || index.get(id)?.supersededBy) return
    downloading.add(id)
    try {
      await download(item)
    } finally {
      downloading.delete(id)
      // Superseded while downloading: its files were left alone until now.
      if (index.get(id)?.supersededBy && !purgeQueue.includes(id)) purgeQueue.push(id)
    }
  }

  const download = async (item: WhatsAppItem) => {
    const { id } = item
    const stored = (await messageStore().get(messageKey(userId, id), { type: 'json' })) as StoredMessage | null
    if (!stored) return index.put({ ...item, state: 'failed', reason: 'error' })
    const message = decodeMessage(stored.message)
    if (message.key && !message.key.participant && message.participant && !message.key.fromMe) message.key.participant = message.participant
    const info = mediaOf(message.message)
    if (!info) return index.put({ ...item, state: 'failed', reason: 'error' })
    // WhatsApp keeps view-once media off linked devices; such a message comes with no
    // key, and one that came with a key isn't kept either, as the sender wanted.
    if (isViewOnce(message.message)) return giveUp(id, { ...stored, attempts: MAX_ATTEMPTS }, new MediaGoneError('View once', 'view-once'))

    try {
      await deletePrefix(waDataStore(), waDataPrefix(userId, id))
      let result
      try {
        result = await downloadReuploaded(id, info, stored)
      } catch (e) {
        // The phone's answer is encrypted with the media key, so without one it is asked for
        // the message instead, if the user wants that. A file the phone uploaded just now
        // that is gone again won't come back by asking.
        if (!(e instanceof MediaGoneError) || !sock || stored.reuploaded) throw e
        const keyless = !info.content.mediaKey
        if (keyless && !(e.reason === 'no-key' && stored.requested)) throw e
        // When there's no room to ask now, it waits and is asked by a later re-ask round.
        if (open.size >= MAX_OPEN_REQUESTS) {
          const now = new Date().toISOString()
          return index.put({ ...item, state: 'waiting', waitingSince: item.waitingSince ?? now, reason: keyless ? 'no-key' : undefined })
        }
        return await askForReupload(id, message, stored)
      }
      if (!result) {
        await deletePrefix(waDataStore(), waDataPrefix(userId, id))
        const hasThumbnail = await storeThumbnail(userId, id, info)
        return index.put({ ...item, state: 'too-large', hasThumbnail })
      }
      const image = item.kind === 'image' ? await readStored(userId, id, result.size) : undefined
      const hasThumbnail = await storeThumbnail(userId, id, info, image)
      index.put({
        ...item,
        state: 'ready',
        size: result.size,
        hasThumbnail,
        duration: result.duration ?? item.duration,
        cut: result.cut,
      })
      if (stored.requested) log(userId, `downloaded ${id}, which was asked for again`)
    } catch (e) {
      if (stored.reuploaded && /MAC/.test((e as Error)?.message ?? '')) {
        // Why a file the phone just uploaded doesn't match its key isn't known yet.
        log(userId, `re-uploaded ${id} fails its MAC check`, { kind: item.kind, ...(await inspectEncrypted(info.content).catch((e) => ({ error: String(e) }))) })
      }
      await giveUp(id, stored, e)
    }
  }

  const downloader = async () => {
    while (!done.signal.aborted) {
      const id = closed ? undefined : index.dequeue()
      if (!id) {
        await sleep(1000, done.signal)
        continue
      }
      await downloadOne(id)
    }
  }

  /** True while a post is waiting to go, so the run doesn't finish before it has. */
  let sending = false

  /**
   * Posts the media the browser queued to the chats it chose. Only this run is
   * connected, so only it can send; a post left behind by a run that died is taken up
   * again once it looks stale.
   */
  const sender = async () => {
    while (!done.signal.aborted) {
      if (closed || !sock) {
        await sleep(SEND_POLL_MS, done.signal)
        continue
      }
      let open: SendRequest[]
      try {
        const stale = Date.now() - SEND_STALE_MS
        open = (await listSends(userId, SEND_KEEP_MS)).filter(
          (r) => r.state === 'queued' || (r.state === 'sending' && Date.parse(r.startedAt ?? r.createdAt) < stale),
        )
      } catch (e) {
        log(userId, 'reading the post queue failed', e)
        await sleep(SEND_POLL_MS, done.signal)
        continue
      }
      sending = open.length > 0
      if (open.length === 0) {
        await sleep(SEND_POLL_MS, done.signal)
        continue
      }
      for (const request of open) {
        if (done.signal.aborted || closed) break
        const claimed: SendRequest = { ...request, state: 'sending', startedAt: new Date().toISOString() }
        await putSend(userId, claimed).catch((e) => log(userId, 'claiming a post failed', e))
        let finished: SendRequest
        try {
          finished = await postToChat(sock, userId, claimed)
        } catch (e) {
          // Whatever went out before this went out; the rest is left to the user to try again.
          finished = {
            ...claimed,
            state: 'failed',
            finishedAt: new Date().toISOString(),
            results: claimed.media.map((m) => ({ name: m.id, sent: false, error: 'Sending failed' })),
            error: (e as Error)?.message?.slice(0, 120) ?? 'Sending failed',
          }
          log(userId, 'posting failed', e)
        }
        await putSend(userId, finished).catch((e) => log(userId, 'writing a post back failed', e))
        log(userId, `posted ${finished.results?.filter((r) => r.sent).length ?? 0} of ${claimed.media.length} to ${claimed.chat}`)
      }
    }
  }

  // Housekeeping: lease, index flushes, retries the user asked for, and deciding when to stop.
  const keeper = async () => {
    let lastRenew = Date.now()
    let lastFlush = Date.now()
    while (!done.signal.aborted) {
      await sleep(1000, done.signal)
      const now = Date.now()
      if (now - lastFlush > INDEX_FLUSH_MS) {
        lastFlush = now
        await settleTouched()
        await index.flush().catch((e) => log(userId, 'index flush failed', e))
      }
      if (now - lastRenew > LEASE_RENEW_MS) {
        lastRenew = now
        // A run that runs out of memory is killed without a word; this leaves a trace.
        const memory = process.memoryUsage()
        if (memory.rss > HIGH_MEMORY_BYTES) {
          const mb = (bytes: number) => Math.round(bytes / 1024 / 1024)
          log(userId, `memory high: ${mb(memory.rss)} MB (heap ${mb(memory.heapUsed)}, buffers ${mb(memory.arrayBuffers)}, external ${mb(memory.external)})`)
        }
        let state: LinkState | undefined
        const holding = await ifHolding(userId, runId, (s) => {
          state = s
          return {
            ...s,
            leaseUntil: new Date(now + LEASE_MS).toISOString(),
            lastSyncAt: s.phase === 'linked' ? new Date(now).toISOString() : s.lastSyncAt,
            pending: index.pending,
            waiting: index.waitingCount,
            retry: undefined,
            thumbnails: undefined,
          }
        }).catch(() => true)
        if (!holding) {
          lost = true
          return finish('lease lost')
        }
        if (state?.phase === 'unlinking' || state?.phase === 'unlinked') return finish('unlink requested')
        if (pairing && state?.phase === 'logged-out') return finish('pairing cancelled')
        for (const id of state?.retry ?? []) {
          const item = index.get(id)
          if (!item || item.supersededBy || !isRetryable(item)) continue
          const stored = (await messageStore().get(messageKey(userId, id), { type: 'json' })) as StoredMessage | null
          if (!stored) continue
          await messageStore().setJSON(messageKey(userId, id), {
            message: stored.message,
            attempts: 0,
            requested: true,
          } satisfies StoredMessage)
          index.put({ ...item, state: 'pending', reason: undefined, waitingSince: undefined })
          index.enqueue(id, true)
        }
        for (const id of state?.thumbnails ?? []) {
          const item = index.get(id)
          if (item && item.state === 'ready' && !item.hasThumbnail) index.put({ ...item, hasThumbnail: true })
        }
        // Hourly, and at once when the phone shows it's online. Not before the waiting
        // items' last requests are known, or each would be asked as if never asked.
        if (waitingMapped) {
          await reask(reaskSoon ? REASK_ONLINE_MS : REASK_MS)
          reaskSoon = false
        }
        const watched = state?.watchedAt ? now - Date.parse(state.watchedAt) < WATCH_GRACE_MS : false
        const quiet = now - lastNews > QUIET_MS
        if (pairing && state?.phase === 'pairing' && now - started > PAIRING_TIMEOUT_MS) return finish('pairing timed out')
        // Requests just sent get a couple of minutes for their answers.
        // Only while some are still open: an answered request needs no grace.
        const answering = open.size > 0 && now - lastAsked < ANSWER_GRACE_MS
        if (
          state?.phase === 'linked' &&
          quiet &&
          index.queue.length === 0 &&
          purgeQueue.length === 0 &&
          !answering &&
          !watched &&
          !sending
        ) {
          return finish('nothing left to do')
        }
      }
      if (now - started > RUN_BUDGET_MS) return finish('time budget reached')
    }
  }

  // The connection loop: reconnect after drops until finished or logged out.
  const connection = async () => {
    let failures = 0
    while (!done.signal.aborted) {
      connect()
      while (!closed && !done.signal.aborted) await sleep(500, done.signal)
      if (done.signal.aborted) break
      const reason = closed?.reason
      if (reason === DisconnectReason.loggedOut) {
        log(userId, 'logged out on the phone')
        // An unlink in progress just goes on; there's no device left to log out.
        await ifHolding(userId, runId, (s) =>
          s.phase === 'unlinking' ? s : { ...s, phase: s.linkedAt ? 'logged-out' : 'unlinked', qr: undefined, pairingCode: undefined },
        )
        await auth.discard()
        return finish('logged out')
      }
      if (reason === DisconnectReason.connectionReplaced) return finish('another connection took over')
      if (pairing && reason === DisconnectReason.timedOut && !isPaired(auth.state.creds)) {
        await ifHolding(userId, runId, (s) => ({ ...s, qr: undefined, error: 'The QR code expired. Try again.' }))
        return finish('QR code expired')
      }
      if (reason === DisconnectReason.restartRequired) continue
      failures++
      if (failures > 5) {
        await ifHolding(userId, runId, (s) => ({ ...s, error: `Could not stay connected to WhatsApp (${reason ?? closed?.error?.message})` }))
        return finish('too many disconnects')
      }
      await sleep(2000 * failures, done.signal)
    }
  }

  // Needs no connection, only the index and the stored messages.
  const checking = (initial.copiesChecked ?? 0) < COPY_CHECK_VERSION && !pairing
    ? checkCopies().catch((e) => log(userId, 'copy check failed', e))
    : Promise.resolve()

  try {
    await Promise.all([connection(), keeper(), purger(), sender(), ...Array.from({ length: PARALLEL_DOWNLOADS }, downloader)])
  } finally {
    await adding
    await checking
    const { state } = await getState(userId)
    if (state.phase === 'unlinking' && state.runId === runId) {
      // Still connected, so the device can be logged out right here.
      if (sock && !closed) await sock.logout().catch((e) => log(userId, 'logout failed', e))
      sock?.end(undefined)
      await auth.discard()
      await deleteEverything(userId)
      log(userId, 'unlinked and deleted')
    } else {
      sock?.end(undefined)
      await auth.flush().catch((e) => log(userId, 'final key flush failed', e))
      await auth.saveCreds().catch(() => {})
      await settleTouched()
      await index.flush().catch((e) => log(userId, 'final index flush failed', e))
      if (!lost) await release(userId, runId, auth, index.pending, index.waitingCount)
    }
    log(userId, `run ended after ${Math.round((Date.now() - started) / 1000)} s`)
  }
}

/**
 * Lets go of the lease. A pairing that never completed leaves nothing worth keeping
 * but its error message, which the tab shows next to the link button.
 */
async function release(userId: string, runId: string, auth: BlobAuthState, pending: number, waiting: number): Promise<void> {
  const held = await ifHolding(userId, runId, ({ runId: _, leaseUntil: __, triggeredAt: ___, ...s }) => ({
    ...s,
    qr: undefined,
    pairingCode: undefined,
    // A pairing that didn't complete goes back to where it started from.
    phase: s.phase === 'pairing' ? (s.linkedAt ? 'logged-out' : 'unlinked') : s.phase,
    pending,
    waiting,
  })).catch((e) => log(userId, 'releasing the lease failed', e))
  if (!held) return
  const { state: after } = await getState(userId)
  if (after.phase === 'unlinked') {
    await auth.discard()
    await deleteEverything(userId)
    if (after.error) await stateStore().setJSON(userId, { phase: 'unlinked', error: after.error } satisfies LinkState)
  }
}

/** Logs the device out on WhatsApp's side, if it can still connect, then deletes everything. */
async function unlink(userId: string): Promise<void> {
  // Started for an unlink with no run connected: connect just long enough to log out.
  try {
    const auth = await blobAuthState(userId)
    if (isPaired(auth.state.creds)) {
      const { version } = await fetchLatestWaWebVersion()
      const sock = makeWASocket({ version, auth: auth.state, logger: quietLogger(userId), browser: Browsers.windows('Desktop'), markOnlineOnConnect: false })
      await new Promise<void>((resolve) => {
        const timeout = setTimeout(resolve, 20_000)
        sock.ev.on('connection.update', async ({ connection }) => {
          if (connection === 'open') {
            await sock.logout().catch(() => {})
            clearTimeout(timeout)
            resolve()
          }
          if (connection === 'close') {
            clearTimeout(timeout)
            resolve()
          }
        })
      })
      sock.end(undefined)
    }
    await auth.discard()
  } catch (e) {
    // The device may already be gone on the phone; deleting is what matters.
    log(userId, 'logout during unlink failed', e)
  }
  await deleteEverything(userId)
  log(userId, 'unlinked and deleted')
}

function defaultType(kind: WhatsAppItem['kind']): string {
  return kind === 'image' ? 'image/jpeg' : kind === 'video' ? 'video/mp4' : 'audio/ogg'
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve()
    const timer = setTimeout(resolve, ms)
    signal.addEventListener('abort', () => {
      clearTimeout(timer)
      resolve()
    }, { once: true })
  })
}

/** Fresh id for a run. */
export const newRunId = () => randomBytes(8).toString('hex')


