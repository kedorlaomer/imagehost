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
  type CreateLabelRequest,
  type Label,
  type Publication,
  type PublicationKind,
  type PublicationRequest,
  type UpdateLabelItemsRequest,
  type UpdateLabelRequest,
} from '../../shared/labels'
import { error, json, readJson } from './http'
import {
  addItems,
  cleanMediaIds,
  cleanText,
  deleteLabel,
  existingMediaIds,
  isNameTaken,
  labelPrefix,
  listLabels,
  liveItems,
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

const notFound = () => error(404, 'Not found')

/** What an admin gets back: a label's publication, without its token. */
const withoutTokens = (label: Label): Label => {
  const strip = (p?: Publication) => p && (({ token: _, ...rest }) => rest)(p)
  return { ...label, feed: strip(label.feed), album: strip(label.album) }
}

/** The owner's view: items whose media is gone are left out. Admins get no tokens. */
function present(label: StoredLabel, existing: Set<string>, asAdmin: boolean): Label {
  const client = toClientLabel({ ...label, items: liveItems(label, existing) })
  return asAdmin ? withoutTokens(client) : client
}

async function presentOne(ownerId: string, label: StoredLabel, asAdmin = false): Promise<Label> {
  return present(label, await existingMediaIds(ownerId), asAdmin)
}

export async function listOwnLabels(ownerId: string, { asAdmin = false } = {}): Promise<Response> {
  const [labels, existing] = await Promise.all([listLabels(labelPrefix(ownerId)), existingMediaIds(ownerId)])
  return json({ labels: labels.map(({ label }) => present(label, existing, asAdmin)) })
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
  const label = addItems(empty, await readSnapshots(ownerId, mediaIds), mediaIds)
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
  const snapshots = await readSnapshots(ownerId, add)
  const removed = new Set(remove)
  const updated = await updateLabel(ownerId, id, (label) => {
    const next = addItems({ ...label, items: label.items.filter((item) => !removed.has(item.mediaId)) }, snapshots, add)
    if (next.items.length > MAX_ITEMS_PER_LABEL) return error(409, `A label can hold at most ${MAX_ITEMS_PER_LABEL} items`)
    return next
  })
  if (!updated) return notFound()
  if (updated instanceof Response) return updated
  return json(await presentOne(ownerId, updated, asAdmin))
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
