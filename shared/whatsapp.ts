// WhatsApp media, shared between the browser and Netlify Functions.

import { IMAGE_TYPES, MAX_IMAGE_BYTES, VIDEO_TYPES } from './media'

/** Files are stored up to this size. Larger videos are cut at a keyframe to fit. */
export const MAX_WHATSAPP_BYTES = 200 * 1024 * 1024

/** Statuses disappear from WhatsApp after a day; older ones are kept but not shown. */
export const STATUS_LIFETIME_MS = 24 * 60 * 60 * 1000

export type WhatsAppKind = 'image' | 'video' | 'audio'

export type WhatsAppItemState =
  /** Known, not downloaded yet. */
  | 'pending'
  | 'ready'
  /** Gone from WhatsApp's servers; the phone has been asked to upload it again and hasn't answered yet. */
  | 'waiting'
  /** Gone from WhatsApp's servers and the phone could not upload it again. */
  | 'unavailable'
  /** Over 200 MB and not a video that could be cut. */
  | 'too-large'
  | 'failed'

export interface WhatsAppItem {
  /** Derived from the WhatsApp message id, so a message seen twice is stored once. */
  id: string
  /** Chat the message is in: a contact, a group, or `status@broadcast` for statuses. */
  chat: string
  /** Who sent it. Absent for messages the user sent. */
  sender?: string
  fromMe: boolean
  isStatus: boolean
  /** When the message was sent. */
  sentAt: string
  kind: WhatsAppKind
  type: string
  /** Bytes stored (after a cut), or WhatsApp's announced size until downloaded. */
  size: number
  state: WhatsAppItemState
  hasThumbnail: boolean
  width?: number
  height?: number
  /** Seconds, videos and audio. */
  duration?: number
  caption?: string
  /** Voice note rather than an audio file. */
  voice?: boolean
  /** The status was deleted by whoever posted it. */
  revoked?: boolean
  /** Set if the video was cut to fit: what the full file was. */
  cut?: { originalSize: number; originalDuration: number }
  /** Gallery media id, once imported. Only in listings. */
  importedAs?: string
  /** Why it isn't downloaded, for unavailable and failed items. */
  reason?: WhatsAppFailure
  /** Waiting items: when the phone was first asked. It is asked hourly for a week. */
  waitingSince?: string
  /**
   * Set if the message is another copy of an earlier message's media (an HD or HEVC
   * version, or the motion of a motion photo): that message's item id. The copies are
   * one picture or video to the user, and only the best is kept.
   */
  alternateOf?: string
  /** Copies sent in a newer codec than H.264 (HEVC or AV1 videos): which. */
  codec?: 'hevc' | 'av1'
  /** A better copy of the same media was kept instead: this one is hidden, and its files are deleted. */
  supersededBy?: string
  /** The files of a superseded copy are deleted. */
  filesDeleted?: boolean
}

export type WhatsAppFailure =
  /** The phone answered that it no longer has the file. */
  | 'not-on-phone'
  /** The phone was asked for a week and never answered. */
  | 'no-answer'
  /** View-once media, which WhatsApp doesn't give linked devices. */
  | 'view-once'
  /** WhatsApp sent no key or location for it. */
  | 'no-key'
  /** Something else; see the stored error. */
  | 'error'

/** How long the phone is asked for a re-upload before an item counts as unavailable. */
export const WAITING_LIMIT_MS = 7 * 24 * 60 * 60 * 1000

/** Item id shared by every copy of the same media: that of the first message. */
export const copyGroupOf = (item: Pick<WhatsAppItem, 'id' | 'alternateOf'>) => item.alternateOf ?? item.id

/**
 * Orders copies of the same media, best first: a complete file before one cut to fit,
 * then more pixels, then H.264 before a newer codec not every browser plays, then more
 * bytes. Of copies alike in all that, the first message's.
 */
export function compareCopies(a: WhatsAppItem, b: WhatsAppItem): number {
  const pixels = (item: WhatsAppItem) => (item.width ?? 0) * (item.height ?? 0)
  return (
    Number(!!a.cut) - Number(!!b.cut) ||
    pixels(b) - pixels(a) ||
    Number(!!a.codec) - Number(!!b.codec) ||
    b.size - a.size ||
    Number(!!a.alternateOf) - Number(!!b.alternateOf)
  )
}

/**
 * The copy to keep, once that can be told: the best one that downloaded. Copies that
 * failed don't count; while a better copy is still to download, it is too early (null).
 */
export function chooseCopy(copies: WhatsAppItem[]): WhatsAppItem | null {
  for (const copy of [...copies].sort(compareCopies)) {
    if (copy.state === 'ready') return copy
    if (copy.state === 'pending' || copy.state === 'waiting') return null
  }
  return null
}

/** The copy to show while none is chosen yet: the best one that can be viewed, else the best. */
export function shownCopy(copies: WhatsAppItem[]): WhatsAppItem {
  const sorted = [...copies].sort(compareCopies)
  return sorted.find((copy) => copy.state === 'ready') ?? sorted[0]
}

/** URL of an item's file, thumbnail or action. The month locates it in the index. */
export const whatsAppItemUrl = (item: Pick<WhatsAppItem, 'id' | 'sentAt'>, part: 'content' | 'thumbnail' | 'video-thumbnail' | 'retry' | 'import') =>
  `/api/whatsapp/media/${item.id}/${part}?m=${item.sentAt.slice(0, 7)}`

/** Whether an item can be copied into My media: a downloaded image or video the gallery can show. */
export function isImportable(item: Pick<WhatsAppItem, 'state' | 'type' | 'kind' | 'size'>): boolean {
  if (item.state !== 'ready') return false
  if (item.kind === 'image') return (IMAGE_TYPES as readonly string[]).includes(item.type) && item.size <= MAX_IMAGE_BYTES
  return item.kind === 'video' && (VIDEO_TYPES as readonly string[]).includes(item.type)
}

/**
 * What a chat may be handed at once. WhatsApp takes photos up to about 16 MB and
 * videos up to about 64 MB; a bigger video is cut at a keyframe to fit first.
 */
export const MAX_OUTBOUND_IMAGE_BYTES = 16 * 1024 * 1024
export const MAX_OUTBOUND_VIDEO_BYTES = 64 * 1024 * 1024
/** Audio came from WhatsApp in the first place; this only keeps a run from holding too much at once. */
export const MAX_OUTBOUND_AUDIO_BYTES = 64 * 1024 * 1024
/** How much a post may say along with its media: what WhatsApp documents for a caption. */
export const MAX_OUTBOUND_TEXT = 1024

/**
 * Media posted to a chat: from the gallery, named by its uploader as well as its id, or
 * from the sender's own WhatsApp tab, named by its item id and month.
 */
export interface OutboundMedia {
  /** Uploader of gallery media; absent for the sender's own. */
  owner?: string
  id: string
  /** Only on WhatsApp items: the month (YYYY-MM) that locates the item in the index. */
  month?: string
}

/**
 * A post of media to one chat, queued for the account's WhatsApp connection.
 * The browser posts it and watches it; the sync run sends it and writes what happened
 * back, so the two never have to hold a connection between them.
 */
export interface SendRequest {
  id: string
  /** Chat it goes to: a contact, a group, or a number typed into the picker. */
  chat: string
  media: OutboundMedia[]
  /** A message that goes with the media, as the caption of the first item that arrives. Optional. */
  text?: string
  /** When it was queued. */
  createdAt: string
  state: SendState
  /** When the run started on it. */
  startedAt?: string
  /** When it was finished, sent or failed alike. */
  finishedAt?: string
  /** What happened to each item, in the order they were queued. */
  results?: SendResult[]
  /** Why nothing was sent: the item was deleted, or too large for WhatsApp. */
  error?: string
}

export type SendState =
  /** Queued; the run picks it up when it is connected. */
  | 'queued'
  /** The run is sending it. */
  | 'sending'
  /** Every item arrived in the chat. */
  | 'sent'
  /** Some of it did not arrive; `results` says which. */
  | 'failed'

export interface SendResult {
  name: string
  sent: boolean
  /** Why it didn't arrive, when it didn't. */
  error?: string
  /** Set when the video had to be cut at a keyframe to fit. */
  cut?: { originalSize: number; originalDuration: number; duration: number }
}

/** Whether asking again could help: not for view-once media or media WhatsApp gave no key for. */
export function isRetryable(item: Pick<WhatsAppItem, 'state' | 'reason'>): boolean {
  return (item.state === 'failed' || item.state === 'unavailable') && item.reason !== 'view-once' && item.reason !== 'no-key'
}

export type WhatsAppPhase =
  /** Never linked, or everything was deleted. */
  | 'unlinked'
  /** Waiting for the phone to scan the QR code or enter the pairing code. */
  | 'pairing'
  | 'linked'
  /** The device was removed on the phone; the media is still here. */
  | 'logged-out'
  | 'unlinking'

export interface WhatsAppStatus {
  phase: WhatsAppPhase
  /** A sync run is connected or about to be. */
  running: boolean
  qr?: string
  pairingCode?: string
  me?: { id: string; name?: string }
  linkedAt?: string
  lastSyncAt?: string
  /** Percent of the history the phone has sent, if a history sync is under way. */
  historyProgress?: number
  /** Files still to download. */
  pending: number
  /** Files waiting for the phone to upload them again. */
  waiting: number
  error?: string
}

export interface WhatsAppChat {
  jid: string
  name: string
  count: number
  latest: string
}

export interface WhatsAppPage {
  items: WhatsAppItem[]
  /** Display names by JID, for chats and senders on this page. */
  names: Record<string, string>
  total: number
  /** Only on the first page of the chats view. */
  chats?: WhatsAppChat[]
}

export interface LinkRequest {
  /** Digits only, with country code. Asks for a pairing code instead of a QR code. */
  phoneNumber?: string
}

/** Best-effort readable name for a JID: a phone number for users, else the JID. */
export function jidLabel(jid: string, names: Record<string, string>): string {
  if (names[jid]) return names[jid]
  const [user, server] = jid.split('@')
  if (server === 's.whatsapp.net') return '+' + user.split(':')[0]
  if (server === 'g.us') return 'Group'
  return user
}
