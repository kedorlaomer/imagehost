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
