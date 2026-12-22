// Shared between the browser and Netlify Functions.
//
// A label groups media; an item can carry any number of labels. Labels belong to one
// user and are named by that user alone, so two users can have a label of the same
// name. Normally the media of a label is the label owner's own, but an admin may put
// anybody's media on any label (see `AdminLabelItemsRequest`); such an item names its
// uploader and is shown, and its file served, like the owner's own.
// Each label can be published as at most one RSS feed and one photo album. A
// publication has its own title and a random id for its URL, so renaming the label
// changes neither. It is either open to anyone with the URL, or additionally needs
// an access token that can be rotated.

import type { MediaKind, MediaOwner } from './media'

export const MAX_LABEL_NAME = 100
export const MAX_LABEL_DESCRIPTION = 2000
export const MAX_PUBLICATION_TITLE = 200
export const MAX_LABELS_PER_USER = 500
export const MAX_ITEMS_PER_LABEL = 5000
/** Most media ids one request may add to or remove from a label. */
export const MAX_ITEMS_PER_REQUEST = 1000
/** A feed lists the newest items only; the album shows all of them. */
export const FEED_ITEMS = 100

export type PublicationKind = 'feed' | 'album'
export const PUBLICATION_KINDS: readonly PublicationKind[] = ['feed', 'album']

export type Access = 'public' | 'token'

export interface Publication {
  /** Random id in the public URL. Fixed for the life of the publication. */
  id: string
  title: string
  access: Access
  /**
   * Set while access is `token`. Rotating it revokes every link handed out with the
   * old one, including links to single files.
   */
  token?: string
  /** A disabled publication answers 404 but keeps its URL and token for later. */
  enabled: boolean
  createdAt: string
}

export interface LabelItem {
  mediaId: string
  addedAt: string
  /**
   * The uploader of the media, when it isn't the label's own owner: an admin can put
   * anybody's media on any label. Only admins are told, and only about the items that
   * name another uploader.
   */
  owner?: string
}

export interface Label {
  id: string
  name: string
  description?: string
  createdAt: string
  /** Newest first. */
  items: LabelItem[]
  feed?: Publication
  album?: Publication
}

/** What admins see of anyone's label on the All labels tab, tokens included. */
export interface AdminLabel {
  id: string
  name: string
  description?: string
  createdAt: string
  itemCount: number
  owner: MediaOwner
  feed?: Publication
  album?: Publication
}

/** A label by owner and id: a label id is only unique within its owner. */
export interface LabelRef {
  owner: string
  id: string
}

/** Media by uploader and id: a label can hold media of more than one uploader. */
export interface MediaRef {
  owner: string
  id: string
}

/**
 * A label as the admin's picker on All media shows it: any user's label with its owner,
 * so that equal names can be told apart. No publication and no token comes with it.
 */
export interface AdminLabelChoice {
  id: string
  name: string
  owner: MediaOwner
  /** The media the label names, as the owner route answers them. */
  items: LabelItem[]
}

/**
 * An admin putting media on, or taking it off, labels of any user, in one request: each
 * change names one label and the media to put on or take off it, by uploader as well as
 * id. Only an admin can do this; a user's own routes never name another user's label or
 * media, and a label can only be created by its own owner.
 */
export interface AdminLabelChange {
  label: LabelRef
  add: MediaRef[]
  remove: MediaRef[]
}

export interface AdminLabelItemsRequest {
  changes: AdminLabelChange[]
}

export interface CreateLabelRequest {
  name: string
  description?: string
  /** Media to label right away. */
  mediaIds?: string[]
}

export interface UpdateLabelRequest {
  name?: string
  /** An empty string removes the description. */
  description?: string
}

export interface UpdateLabelItemsRequest {
  add?: string[]
  remove?: string[]
}

/** Creates the publication if it does not exist yet; omitted fields keep their value. */
export interface PublicationRequest {
  title?: string
  access?: Access
  enabled?: boolean
}

export interface PublicAlbumItem {
  id: string
  name: string
  kind: MediaKind
  type: string
  size: number
  hasThumbnail: boolean
  width?: number
  height?: number
  duration?: number
  addedAt: string
}

export interface PublicAlbum {
  title: string
  description?: string
  items: PublicAlbumItem[]
}

const withToken = (path: string, token: string | undefined) =>
  token ? `${path}?token=${encodeURIComponent(token)}` : path

export function publicationPath(kind: PublicationKind, publication: Pick<Publication, 'id' | 'token'>): string {
  return withToken(`/${kind === 'feed' ? 'feeds' : 'albums'}/${publication.id}`, publication.token)
}

export function publicMediaPath(publicationId: string, mediaId: string, part: 'content' | 'thumbnail', token?: string): string {
  return withToken(`/api/public/${publicationId}/media/${mediaId}/${part}`, token)
}

/**
 * What an album URL that doesn't work says, word for word in the page the function
 * renders and in the app that enhances it, so a link reads the same either way.
 */
export const ALBUM_UNAVAILABLE = 'This album does not exist, is switched off, or the link is no longer valid.'

const ADDED_DAY = new Intl.DateTimeFormat('en', { year: 'numeric', month: 'short', day: 'numeric' })

/** When an item was added to an album, the way an album caption shows it. */
export function formatAdded(iso: string): string {
  return ADDED_DAY.format(new Date(iso))
}
