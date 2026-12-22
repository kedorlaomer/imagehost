// Request handling for labels, shared by the owner's routes (owner = the signed-in
// user) and the admin routes (owner taken from the URL). The function files only
// decide who the owner is.
import {
  MAX_ITEMS_PER_LABEL,
  MAX_ITEMS_PER_REQUEST,
  MAX_LABEL_DESCRIPTION,
  MAX_LABEL_NAME,
  MAX_LABELS_PER_USER,
  MAX_PUBLICATION_TITLE,
  type AdminLabelChange,
  type AdminLabelChoice,
  type AdminLabelItemsRequest,
  type CreateLabelRequest,
  type Label,
  type LabelRef,
  type MediaRef,
  type Publication,
  type PublicationKind,
  type PublicationRequest,
  type UpdateLabelItemsRequest,
  type UpdateLabelRequest,
} from '../../shared/labels'
import { error, json, readJson } from './http'
import { loadOwners } from './owners'
import {
  addItems,
  cleanMediaIds,
  cleanText,
  deleteLabel,
  getLabel,
  isLabelId,
  isNameTaken,
  itemOwner,
  labelPrefix,
  listLabels,
  liveItems,
  mediaKey,
  mediaLiveness,
  newAccessToken,
  newLabelId,
  newPublicationId,
  publicationStore,
  putNewLabel,
  readSnapshots,
  toClientLabel,
  updateLabel,
  type PublicationIndexEntry,
  type StoredLabel,
} from './labels'
import { ANONYMOUS_OWNER, isMediaId, isOwnerId } from './storage'

const notFound = () => error(404, 'Not found')

/** What an admin gets back: a label's publication, without its token. */
const withoutTokens = (label: Label): Label => {
  const strip = (p?: Publication) => p && (({ token: _, ...rest }) => rest)(p)
  return { ...label, feed: strip(label.feed), album: strip(label.album) }
}

/** The owner's view: items whose media is gone are left out. Admins get no tokens. */
function present(
  ownerId: string,
  label: StoredLabel,
  exists: (ownerId: string, mediaId: string) => boolean,
  asAdmin: boolean,
): Label {
  const client = toClientLabel({ ...label, items: liveItems(label, ownerId, exists) })
  return asAdmin ? withoutTokens(client) : client
}

async function presentOne(ownerId: string, label: StoredLabel, asAdmin = false): Promise<Label> {
  return present(ownerId, label, await mediaLiveness([{ ownerId, label }]), asAdmin)
}

export async function listOwnLabels(ownerId: string, { asAdmin = false } = {}): Promise<Response> {
  const labels = await listLabels(labelPrefix(ownerId))
  const exists = await mediaLiveness(labels)
  return json({ labels: labels.map(({ label }) => present(ownerId, label, exists, asAdmin)) })
}

/**
 * Every label of every user, for the admin's picker on All media, where media of any
 * uploader can be labelled with any label. Nobody's tokens come with it, and each label
 * carries only the media ids the picker needs to know which of the items being labelled
 * it already has.
 */
export async function listLabelChoices(): Promise<Response> {
  const [labels, ownerOf] = await Promise.all([listLabels(), loadOwners('admin-label-choices')])
  // A label may name media of more than one uploader, so every uploader it names is asked.
  const exists = await mediaLiveness(labels)
  const choices: AdminLabelChoice[] = labels.map(({ ownerId, label }) => ({
    id: label.id,
    name: label.name,
    owner: ownerOf(ownerId),
    // Media that is gone is left out, so the picker offers only what is still there.
    items: liveItems(label, ownerId, exists).map(({ mediaId, addedAt, ownerId: mediaOwner }) => ({ mediaId, addedAt, owner: mediaOwner })),
  }))
  return json({ labels: choices })
}

export async function createLabel(ownerId: string, req: Request, { asAdmin = false } = {}): Promise<Response> {
  const body = await readJson<CreateLabelRequest>(req)
  if (body instanceof Response) return body
  const name = cleanText(body.name, 'name', MAX_LABEL_NAME, { required: true })
  if (name instanceof Response) return name
  const description = cleanText(body.description, 'description', MAX_LABEL_DESCRIPTION)
  if (description instanceof Response) return description
  const mediaIds = cleanMediaIds(body.mediaIds, MAX_ITEMS_PER_REQUEST)
  if (mediaIds instanceof Response) return mediaIds

  const labels = await listLabels(labelPrefix(ownerId))
  if (labels.length >= MAX_LABELS_PER_USER) return error(409, `You can have at most ${MAX_LABELS_PER_USER} labels`)
  if (isNameTaken(labels, name!)) return error(409, `There is already a label called “${name}”`)

  const empty: StoredLabel = {
    id: newLabelId(),
    name: name!,
    description: description || undefined,
    createdAt: new Date().toISOString(),
    items: [],
  }
  const refs: MediaRef[] = mediaIds.map((id) => ({ owner: ownerId, id }))
  const label = addItems(empty, ownerId, await readSnapshots(refs), refs)
  if (!(await putNewLabel(ownerId, label))) return error(409, 'Please try again')
  return json(await presentOne(ownerId, label, asAdmin), 201)
}

export async function changeLabel(ownerId: string, id: string, req: Request): Promise<Response> {
  const body = await readJson<UpdateLabelRequest>(req)
  if (body instanceof Response) return body
  const name = cleanText(body.name, 'name', MAX_LABEL_NAME)
  if (name instanceof Response) return name
  if (name === '') return error(400, 'Missing name')
  const description = cleanText(body.description, 'description', MAX_LABEL_DESCRIPTION)
  if (description instanceof Response) return description

  if (name !== undefined && isNameTaken(await listLabels(labelPrefix(ownerId)), name, id)) {
    return error(409, `There is already a label called “${name}”`)
  }
  // Renaming touches neither feed nor album: they have their own title and URL.
  const updated = await updateLabel(ownerId, id, (label) => ({
    ...label,
    name: name ?? label.name,
    description: description === undefined ? label.description : description || undefined,
  }))
  if (!updated) return notFound()
  if (updated instanceof Response) return updated
  return json(await presentOne(ownerId, updated))
}

export async function removeLabel(ownerId: string, id: string): Promise<Response> {
  return (await deleteLabel(ownerId, id)) ? new Response(null, { status: 204 }) : notFound()
}

export async function changeLabelItems(ownerId: string, id: string, req: Request, { asAdmin = false } = {}): Promise<Response> {
  const body = await readJson<UpdateLabelItemsRequest>(req)
  if (body instanceof Response) return body
  const add = cleanMediaIds(body.add, MAX_ITEMS_PER_REQUEST)
  if (add instanceof Response) return add
  const remove = cleanMediaIds(body.remove, MAX_ITEMS_PER_REQUEST)
  if (remove instanceof Response) return remove

  // Read before the update, which may be retried; snapshots don't change.
  const refs: MediaRef[] = add.map((id) => ({ owner: ownerId, id }))
  const snapshots = await readSnapshots(refs)
  const removed = new Set(remove)
  const updated = await updateLabel(ownerId, id, (label) => {
    const next = addItems({ ...label, items: label.items.filter((item) => !removed.has(item.mediaId)) }, ownerId, snapshots, refs)
    if (next.items.length > MAX_ITEMS_PER_LABEL) return error(409, `A label can hold at most ${MAX_ITEMS_PER_LABEL} items`)
    return next
  })
  if (!updated) return notFound()
  if (updated instanceof Response) return updated
  return json(await presentOne(ownerId, updated, asAdmin))
}

const badRequest = (what: string) => error(400, `Invalid ${what}`)

function isRealOwner(value: unknown): value is string {
  return typeof value === 'string' && isOwnerId(value) && value !== ANONYMOUS_OWNER
}

/** A `{ owner, id }` reference to an existing label: a real user's, by its id. */
const isLabelRef = (part: { owner?: unknown; id?: unknown }) =>
  isRealOwner(part.owner) && typeof part.id === 'string' && isLabelId(part.id)

/** A `{ owner, id }` reference to an existing media item: a real user's, by its id. */
const isMediaRef = (part: { owner?: unknown; id?: unknown }) =>
  isRealOwner(part.owner) && typeof part.id === 'string' && isMediaId(part.id)

/**
 * Reads a list of `{ owner, id }` references from a request body. Anything that isn't
 * a reference to something that exists is refused as a whole, so a request never
 * changes half of what it meant to change.
 */
function cleanRefs<T extends { owner: string; id: string }>(
  value: unknown,
  valid: (part: { owner?: unknown; id?: unknown }) => boolean,
  max: number,
  what: string,
): T[] | Response {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > max) return badRequest(what)
  const refs: T[] = []
  for (const entry of value) {
    const part = entry as { owner?: unknown; id?: unknown } | null
    if (!part || typeof part !== 'object' || !valid(part)) return badRequest(what)
    const ref = { owner: part.owner as string, id: part.id as string }
    if (!refs.some((seen) => mediaKey(seen.owner, seen.id) === mediaKey(ref.owner, ref.id))) refs.push(ref as T)
  }
  return refs
}

/**
 * Puts media on, or takes it off, labels of any user: what an admin does on All media,
 * where the labels come from everybody and the media may come from several uploaders at
 * once. A label or an item that isn't there is a 404, as everywhere else, and a request
 * that names anything else is refused as a whole, so nothing is changed halfway. Every
 * change names its own media, and the last label changed is answered with: the picker
 * applies as one thing, so the items are the same for all of them.
 */
export async function changeLabelItemsAnywhere(req: Request): Promise<Response> {
  const body = await readJson<AdminLabelItemsRequest>(req)
  if (body instanceof Response) return body
  if (!Array.isArray(body?.changes) || body.changes.length > MAX_LABELS_PER_USER) return badRequest('changes')

  const changes: AdminLabelChange[] = []
  for (const change of body.changes) {
    const part = (change ?? {}) as { label?: unknown; add?: unknown; remove?: unknown }
    if (!part.label || typeof part.label !== 'object' || !isLabelRef(part.label as { owner?: unknown; id?: unknown })) return badRequest('label')
    const label = part.label as LabelRef
    if (changes.some((seen) => seen.label.owner === label.owner && seen.label.id === label.id)) return badRequest('label')
    const add = cleanRefs<MediaRef>(part.add, isMediaRef, MAX_ITEMS_PER_REQUEST, 'media')
    if (add instanceof Response) return add
    const remove = cleanRefs<MediaRef>(part.remove, isMediaRef, MAX_ITEMS_PER_REQUEST, 'media')
    if (remove instanceof Response) return remove
    changes.push({ label, add, remove })
  }

  // Every label is there before anything is changed, so a request that names one that
  // has gone leaves all of them as they were.
  for (const { label } of changes) if (!(await getLabel(label.owner, label.id))) return notFound()

  // Read before the updates, which may be retried; snapshots don't change.
  const snapshots = await readSnapshots(changes.flatMap(({ add }) => add))

  let changed: { ownerId: string; label: StoredLabel } | undefined
  for (const { label, add, remove } of changes) {
    const removed = new Set(remove.map((ref) => mediaKey(ref.owner, ref.id)))
    const updated = await updateLabel(label.owner, label.id, (current) => {
      const keep = current.items.filter((item) => !removed.has(mediaKey(itemOwner(label.owner, item), item.mediaId)))
      const items = addItems({ ...current, items: keep }, label.owner, snapshots, add).items
      if (items.length > MAX_ITEMS_PER_LABEL) return error(409, `A label can hold at most ${MAX_ITEMS_PER_LABEL} items`)
      return { ...current, items }
    })
    if (!updated) return notFound()
    if (updated instanceof Response) return updated
    changed = { ownerId: label.owner, label: updated }
  }
  if (!changed) return badRequest('changes')
  return json(await presentOne(changed.ownerId, changed.label, true))
}

/**
 * Creates or changes the label's feed or album. Admins may only switch an existing
 * publication on or off; they never see or set its title, access or token.
 */
export async function putPublication(
  ownerId: string,
  id: string,
  kind: PublicationKind,
  req: Request,
  { asAdmin = false } = {},
): Promise<Response> {
  const body = await readJson<PublicationRequest>(req)
  if (body instanceof Response) return body
  const title = cleanText(body.title, 'title', MAX_PUBLICATION_TITLE)
  if (title instanceof Response) return title
  if (title === '') return error(400, 'Missing title')
  if (body.access !== undefined && body.access !== 'public' && body.access !== 'token') return error(400, 'Invalid access')
  if (body.enabled !== undefined && typeof body.enabled !== 'boolean') return error(400, 'Invalid enabled')
  if (asAdmin && (title !== undefined || body.access !== undefined)) return error(400, 'Admins can only switch publications on or off')

  // The index entry for a new publication is written first, so the publication can
  // be found as soon as the label names it. If it turns out not to be needed (the
  // publication existed already, or the label is gone), it is removed again.
  const candidate = newPublicationId()
  const entry: PublicationIndexEntry = { ownerId, labelId: id, kind, createdAt: new Date().toISOString() }
  if (!asAdmin) await publicationStore().setJSON(candidate, entry)

  const updated = await updateLabel(ownerId, id, (label) => {
    const existing = label[kind]
    if (!existing && asAdmin) return notFound()
    const access = body.access ?? existing?.access ?? 'public'
    const publication: Publication = {
      id: existing?.id ?? candidate,
      title: title ?? existing?.title ?? label.name,
      access,
      // Switching to token access issues a token; switching to public drops it, so a
      // later switch back issues a fresh one rather than reviving an old link.
      token: access === 'token' ? (existing?.token ?? newAccessToken()) : undefined,
      enabled: body.enabled ?? existing?.enabled ?? true,
      createdAt: existing?.createdAt ?? entry.createdAt,
    }
    return { ...label, [kind]: publication }
  })
  const used = !!updated && !(updated instanceof Response) && updated[kind]?.id === candidate
  if (!asAdmin && !used) await publicationStore().delete(candidate)
  if (!updated) return notFound()
  if (updated instanceof Response) return updated
  return json(await presentOne(ownerId, updated, asAdmin))
}

/** Deletes the label's feed or album for good: its URL stops working and is not reused. */
export async function deletePublication(ownerId: string, id: string, kind: PublicationKind): Promise<Response> {
  let removedId: string | undefined
  const updated = await updateLabel(ownerId, id, (label) => {
    if (!label[kind]) return notFound()
    removedId = label[kind].id
    const { [kind]: _, ...rest } = label
    return rest
  })
  if (!updated) return notFound()
  if (updated instanceof Response) return updated
  if (removedId) await publicationStore().delete(removedId)
  return new Response(null, { status: 204 })
}

/** Replaces the access token, which revokes every link handed out with the old one. */
export async function rotateToken(ownerId: string, id: string, kind: PublicationKind): Promise<Response> {
  const updated = await updateLabel(ownerId, id, (label) => {
    const publication = label[kind]
    if (!publication) return notFound()
    if (publication.access !== 'token') return error(409, `The ${kind} is public and has no token`)
    return { ...label, [kind]: { ...publication, token: newAccessToken() } }
  })
  if (!updated) return notFound()
  if (updated instanceof Response) return updated
  return json(await presentOne(ownerId, updated))
}
