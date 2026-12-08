// Shared between the browser and Netlify Functions.
//
// A label groups some of one user's media; an item can carry any number of labels.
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

/** What admins see of a publication: everything but the token. */
export type PublicationSummary = Omit<Publication, 'token'>

/** What admins see of anyone's label. */
export interface AdminLabel {
  id: string
  name: string
  description?: string
  createdAt: string
  itemCount: number
  owner: MediaOwner
  feed?: PublicationSummary
  album?: PublicationSummary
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
