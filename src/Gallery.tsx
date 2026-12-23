import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from 'react'
import { formatBytes, IMAGE_TYPES, ownerLabel, VIDEO_TYPES, type MediaOwner, type MediaRecord } from '../shared/media'
import type { OutboundMedia, SendRequest, WhatsAppChat } from '../shared/whatsapp'
import { chatName } from './ChatPicker'
import { LabelPicker, type LabelChanges, type PickMedia } from './LabelPicker'
import { Lightbox } from './Lightbox'
import { SendPicker } from './SendPicker'
import { adminLabelApi, labelApi, useAdminLabels, useLabels } from './labelApi'
import { usePreloadNeighbours } from './preload'
import { uploadFile, validate } from './upload'
import { loadChats, postMedia, postStatus } from './whatsappApi'

/** In the admin view every item carries its uploader; in the user's own view none does. */
type Item = MediaRecord & { owner?: MediaOwner }

/** A label from either list: of the signed-in user, or of anybody on the All media tab. */
type AnyLabel = { id: string; name: string; items: { mediaId: string; owner?: string }[]; owner?: MediaOwner }

export type GalleryMode = 'mine' | 'all'

// The admin routes address an item by owner and id; the user's own routes by id alone.
const itemUrl = (item: Item) =>
  item.owner ? `/api/admin/media/${encodeURIComponent(item.owner.id)}/${item.id}` : `/api/media/${item.id}`
const itemKey = (item: Item) => (item.owner ? `${item.owner.id}/${item.id}` : item.id)
/** How a piece of media is named inside a label: by its uploader, or by nobody in one's own view. */
const mediaKeyOf = (item: Item) => `${item.owner?.id ?? ''}/${item.id}`
/** Anonymous uploads have no owner who could put a label on them. */
const isSignedIn = (item: Item) => !!item.owner && !item.owner.anonymous

interface UploadItem {
  key: string
  name: string
  progress: number
  error?: string
}

/** A post of gallery media to a chat, on its way to or already at the chat. */
interface PostItem {
  key: string
  /** Who it goes to, as the picker named it. */
  to: string
  count: number
  /** Whether a message went along with the media. */
  text?: boolean
  state: SendRequest['state']
  /** How much of it arrived, once the post is over. */
  sent?: number
  error?: string
}

const ACCEPT = [...IMAGE_TYPES, ...VIDEO_TYPES].join(',')
const PARALLEL_FILES = 2
const PARALLEL_DELETES = 4
/** How often a post is asked about while it is on its way. */
const POST_POLL_MS = 2000
/** A post that is still queued after this long is given up on in the gallery; it stays queued. */
const POST_GIVE_UP_MS = 5 * 60 * 1000

/** What a post is up to, in words. */
function postLine(post: PostItem): string {
  const items = `${post.count} item${post.count === 1 ? '' : 's'}${post.text ? ' and a message' : ''}`
  const to = `to ${post.to}`
  if (post.state === 'queued') return `Posting ${items} ${to} — waiting for your WhatsApp connection`
  if (post.state === 'sending') return `Posting ${items} ${to}…`
  if (post.state === 'sent') return `Posted ${items} ${to}`
  return `Posted ${post.sent ?? 0} of ${items} ${to}${post.error ? ` · ${post.error}` : ''}`
}

/** How much of a post arrived: the media, and the message when there was one. */
const landedOf = (request: SendRequest) =>
  (request.results?.filter((r) => r.sent).length ?? 0) + (request.textResult?.sent ? 1 : 0)

async function deleteMedia(item: Item): Promise<void> {
  const res = await fetch(itemUrl(item), { method: 'DELETE', credentials: 'same-origin' })
  // 404 means it is already gone, which is what the user wanted.
  if (!res.ok && res.status !== 404) throw new Error(`Delete failed (${res.status})`)
}

function formatDuration(seconds: number): string {
  const s = Math.round(seconds)
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

export function Gallery({ mode = 'mine' }: { mode?: GalleryMode }) {
  const isAll = mode === 'all'
  const [items, setItems] = useState<Item[] | null>(null)
  const [ownerFilter, setOwnerFilter] = useState('')
  const [loadError, setLoadError] = useState<string>()
  const [uploads, setUploads] = useState<UploadItem[]>([])
  const [selected, setSelected] = useState<Item | null>(null)
  const [selecting, setSelecting] = useState(false)
  const [checked, setChecked] = useState<Set<string>>(new Set())
  const [deleteError, setDeleteError] = useState<string>()
  const [dragging, setDragging] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)
  const [labelFilter, setLabelFilter] = useState('')
  /** Media ids whose labels are being edited. */
  const [labelling, setLabelling] = useState<string[] | null>(null)
  /** The chats a post could go to; null while the account isn't linked to WhatsApp. */
  const [chats, setChats] = useState<WhatsAppChat[] | null>(null)
  /** The keys of the media being posted, so the picker can be reopened on the same ones. */
  const [posting, setPosting] = useState<string[] | null>(null)
  const [posts, setPosts] = useState<PostItem[]>([])
  const [sendError, setSendError] = useState<string>()

  const load = useCallback(async () => {
    try {
      const res = await fetch(isAll ? '/api/admin/media' : '/api/media', { credentials: 'same-origin' })
      if (!res.ok) throw new Error(`Could not load ${isAll ? 'all media' : 'your media'} (${res.status})`)
      setItems((await res.json()).items)
      setLoadError(undefined)
    } catch (e) {
      setLoadError((e as Error).message)
    }
  }, [isAll])

  useEffect(() => {
    load()
  }, [load])

  // Which chats a post could go to, asked for once. Not linked, nothing is offered; a
  // failure leaves the gallery without a post rather than nagging about it.
  useEffect(() => {
    loadChats()
      .then(setChats)
      .catch(() => setChats(null))
  }, [])

  // A post goes out in the account's sync run, which holds the WhatsApp connection and not
  // this browser; it is asked about until it is over, then left to be dismissed.
  /** When each post was queued, for the gallery to give up on one that never goes out. */
  const queuedAt = useRef(new Map<string, number>())
  const onTheWay = posts.filter((p) => p.state === 'queued' || p.state === 'sending').map((p) => p.key).join(',')
  useEffect(() => {
    if (!onTheWay) return
    const timer = setInterval(() => {
      if (document.visibilityState !== 'visible') return
      for (const key of onTheWay.split(',')) {
        // Long past the time a post should have gone out: nothing more is asked about it
        // here, and it stays queued, to go out with the next connection.
        if (Date.now() - (queuedAt.current.get(key) ?? Date.now()) > POST_GIVE_UP_MS) {
          queuedAt.current.delete(key)
          setPosts((list) =>
            list.map((p) => (p.key === key ? { ...p, state: 'failed', error: 'Your WhatsApp connection is not up' } : p)),
          )
          continue
        }
        postStatus(key)
          .then((request) => {
            queuedAt.current.delete(key)
            setPosts((list) =>
              list.map((p) =>
                p.key === key
                  ? { ...p, state: request.state, sent: landedOf(request), error: request.error }
                  : p,
              ),
            )
          })
          .catch((e) => {
            // The post is gone from the queue, so there is nothing left to ask about it.
            queuedAt.current.delete(key)
            setSendError((e as Error).message)
            setPosts((list) => list.filter((p) => p.key !== key))
          })
      }
    }, POST_POLL_MS)
    return () => clearInterval(timer)
  }, [onTheWay])

  const owners = useMemo(() => {
    const counts = new Map<string, { owner: MediaOwner; count: number }>()
    for (const item of items ?? []) {
      if (!item.owner) continue
      const entry = counts.get(item.owner.id) ?? { owner: item.owner, count: 0 }
      entry.count++
      counts.set(item.owner.id, entry)
    }
    return [...counts.values()].sort((a, b) => ownerLabel(a.owner).localeCompare(ownerLabel(b.owner)))
  }, [items])

  const ownerItems = ownerFilter ? (items ?? []).filter((item) => item.owner?.id === ownerFilter) : items
  let visible = ownerItems
  const checkedItems = visible?.filter((item) => checked.has(itemKey(item))) ?? []

  // In the admin view the labels come from everybody, so that media of any uploader can
  // be labelled with any label; in the user's own view from their own. What is being
  // labelled names its uploader there, since a label may hold anybody's media.
  const { labels: ownLabels, error: ownLabelError, setError: setOwnLabelError, reload: reloadOwnLabels, run: runOwn } = useLabels(!isAll)
  const { labels: allLabels, error: allLabelError, setError: setAllLabelError, reload: reloadAllLabels } = useAdminLabels(isAll)
  const labels: AnyLabel[] | null = isAll ? allLabels : ownLabels
  const labelError = isAll ? allLabelError : ownLabelError
  const setLabelError = isAll ? setAllLabelError : setOwnLabelError
  const reloadLabels = isAll ? reloadAllLabels : reloadOwnLabels

  // The media being labelled, by uploader as well as id. Anonymous uploads have no owner
  // who could put a label on them, so they are left out of what gets labelled.
  const labelled: PickMedia[] = (labelling ?? []).flatMap((key) => (items ?? []).filter((item) => itemKey(item) === key)).map(
    (item) => ({ owner: item.owner?.id, id: item.id }),
  )
  // A label may name the same media of two uploaders, so the keys carry the uploader.
  const labelsOf = useMemo(() => {
    const byMedia = new Map<string, string[]>()
    for (const label of labels ?? []) {
      for (const item of label.items) {
        const key = `${item.owner ?? ''}/${item.mediaId}`
        byMedia.set(key, [...(byMedia.get(key) ?? []), label.name])
      }
    }
    return byMedia
  }, [labels])

  // Anonymous uploads have no owner who could put a label on them, so a selection with
  // any of them isn't labelled at all rather than by accident.
  const canLabel = !isAll || (checked.size > 0 && checkedItems.every(isSignedIn))

  // The media being posted to a chat, named by its uploader as well as its id, as the
  // post route wants it. On the All media tab an admin posts media of any uploader.
  const postable: OutboundMedia[] = (posting ?? [])
    .flatMap((key) => (items ?? []).filter((item) => itemKey(item) === key))
    .map((item) => ({ ...(item.owner ? { owner: item.owner.id } : {}), id: item.id }))

  // Whose label a filter names: on All media a label id alone would not say whose it is,
  // so the filter, and the option it comes from, name the uploader as well.
  const labelFilterKey = (label: AnyLabel) => (isAll ? `${label.owner?.id ?? ''}/${label.id}` : label.id)
  // Uploaders may have a label of the same name, so those say whose it is.
  const duplicated = useMemo(() => {
    const names = new Map<string, number>()
    for (const label of labels ?? []) {
      const name = label.name.toLocaleLowerCase()
      names.set(name, (names.get(name) ?? 0) + 1)
    }
    return (label: AnyLabel) => (names.get(label.name.toLocaleLowerCase()) ?? 0) > 1
  }, [labels])
  const filterLabel = labels?.find((l) => labelFilterKey(l) === labelFilter)
  if (filterLabel) {
    const on = new Set(filterLabel.items.map((item) => `${item.owner ?? ''}/${item.mediaId}`))
    visible = visible?.filter((item) => on.has(`${item.owner?.id ?? ''}/${item.id}`)) ?? null
  }

  async function applyLabels({ changes, create }: LabelChanges) {
    setLabelError(undefined)
    if (isAll) {
      // One request puts the media on, or off, every label the picker changed.
      const wanted = changes.map(({ label, add, remove }) => ({
        label: { owner: label.owner?.id ?? '', id: label.id },
        add: add.map(({ owner, id }) => ({ owner: owner ?? '', id })),
        remove: remove.map(({ owner, id }) => ({ owner: owner ?? '', id })),
      }))
      try {
        await adminLabelApi.setItems(wanted)
      } catch (e) {
        // The dialog stays open, so the change can be tried again.
        setLabelError((e as Error).message)
        return
      }
    } else {
      for (const { label, add, remove } of changes) {
        const ids = (media: PickMedia[]) => media.map(({ id }) => id)
        const result = await runOwn(() => labelApi.items(label.id, { add: ids(add), remove: ids(remove) }))
        if (!result) return
      }
      for (const name of create) {
        if (!(await runOwn(() => labelApi.create({ name, mediaIds: labelling ?? [] })))) return
      }
    }
    await reloadLabels()
    setLabelling(null)
    setChecked(new Set())
    setSelecting(false)
  }

  /** Queues the post the picker chose, and starts watching it on its way. */
  async function startPost(chat: string, message: string) {
    const media = postable
    const to = chats?.find((c) => c.jid === chat)
    setSendError(undefined)
    setPosting(null)
    try {
      const request = await postMedia(chat, media, message || undefined)
      queuedAt.current.set(request.id, Date.now())
      setPosts((list) => [
        ...list,
        {
          key: request.id,
          to: to ? chatName(to) : `+${chat.split('@')[0]}`,
          count: media.length,
          text: !!message,
          state: request.state,
        },
      ])
    } catch (e) {
      setSendError((e as Error).message)
    }
    setChecked(new Set())
    setSelecting(false)
  }

  const patchUpload = (key: string, patch: Partial<UploadItem>) =>
    setUploads((list) => list.map((u) => (u.key === key ? { ...u, ...patch } : u)))

  async function addFiles(files: FileList | File[]) {
    const queue = Array.from(files).map((file) => ({ file, key: crypto.randomUUID(), error: validate(file) }))
    setUploads((list) => [
      ...list,
      ...queue.map(({ file, key, error }) => ({ key, name: file.name, progress: 0, error: error ?? undefined })),
    ])

    const pending = queue.filter((q) => !q.error)
    const worker = async () => {
      for (let next = pending.shift(); next; next = pending.shift()) {
        const { file, key } = next
        try {
          const record = await uploadFile(file, (progress) => patchUpload(key, { progress }))
          setItems((list) => [record, ...(list ?? [])])
          setUploads((list) => list.filter((u) => u.key !== key))
        } catch (e) {
          patchUpload(key, { error: `${file.name}: ${(e as Error).message}` })
        }
      }
    }
    await Promise.all(Array.from({ length: PARALLEL_FILES }, worker))
  }

  /** Removes the items from the grid at once, and puts back any whose delete failed. */
  async function remove(targets: Item[]) {
    const label = targets.length === 1 ? `“${targets[0].name}”` : `${targets.length} items`
    const whose = isAll ? ` uploaded by ${[...new Set(targets.map((t) => ownerLabel(t.owner!)))].join(', ')}` : ''
    if (targets.length === 0 || !confirm(`Delete ${label}${whose} for good? This cannot be undone.`)) return

    const keys = new Set(targets.map(itemKey))
    setItems((list) => list?.filter((item) => !keys.has(itemKey(item))) ?? null)
    setSelected(null)
    setChecked(new Set())
    setSelecting(false)
    setDeleteError(undefined)

    const queue = [...targets]
    const failed: Item[] = []
    const worker = async () => {
      for (let next = queue.shift(); next; next = queue.shift()) {
        await deleteMedia(next).catch(() => failed.push(next))
      }
    }
    await Promise.all(Array.from({ length: PARALLEL_DELETES }, worker))

    // Deleted media drops off its labels; reloading keeps the label counts right.
    reloadLabels()
    if (failed.length > 0) {
      setItems((list) => [...failed, ...(list ?? [])].sort((a, b) => b.createdAt.localeCompare(a.createdAt)))
      setDeleteError(`Could not delete ${failed.length === 1 ? `“${failed[0].name}”` : `${failed.length} items`}. Please try again.`)
    }
  }

  function toggle(key: string) {
    setChecked((set) => {
      const next = new Set(set)
      if (!next.delete(key)) next.add(key)
      return next
    })
  }

  /** Which of the items on screen is open, for the lightbox to flip through. */
  const openIndex = selected ? (visible?.findIndex((item) => itemKey(item) === itemKey(selected)) ?? -1) : -1

  // The ones on either side of the open item are asked for at once, so a swipe lands on media
  // that is already there rather than on a wait for it to arrive.
  usePreloadNeighbours(visible ?? [], openIndex, (item) => ({ url: `${itemUrl(item)}/content`, kind: item.kind }))

  function step(delta: 1 | -1) {
    const next = visible?.[openIndex + delta]
    if (next) setSelected(next)
  }

  function onDrop(e: DragEvent) {
    e.preventDefault()
    if (isAll) return
    setDragging(false)
    if (e.dataTransfer.files.length) addFiles(e.dataTransfer.files)
  }

  return (
    <section
      className={`gallery${dragging ? ' dragging' : ''}`}
      onDragOver={(e) => {
        e.preventDefault()
        if (!isAll) setDragging(true)
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setDragging(false)
      }}
      onDrop={onDrop}
    >
      <div className="toolbar">
        {selecting ? (
          <>
            <button
              className="danger"
              disabled={checked.size === 0}
              onClick={() => remove(checkedItems)}
            >
              Delete {checked.size || ''}
            </button>
            <button
              className="secondary"
              disabled={checked.size === 0 || !labels || !canLabel}
              onClick={() => setLabelling(checkedItems.map(itemKey))}
            >
              Label…
            </button>
            {!!chats && (
              <button
                className="secondary"
                disabled={checked.size === 0 || (isAll && !checkedItems.every(isSignedIn))}
                onClick={() => setPosting(checkedItems.map(itemKey))}
              >
                WhatsApp…
              </button>
            )}
            <button
              className="link"
              onClick={() => {
                setSelecting(false)
                setChecked(new Set())
              }}
            >
              Cancel
            </button>
            <span className="muted">
              {checked.size} selected
              {isAll && checked.size > 0 && !canLabel && ' · anonymous uploads cannot be labelled'}
            </span>
          </>
        ) : (
          <>
            {!isAll && <button onClick={() => inputRef.current?.click()}>Upload</button>}
            {!!visible?.length && (
              <button className="secondary" onClick={() => setSelecting(true)}>
                Select
              </button>
            )}
            {isAll && (
              <select
                value={ownerFilter}
                onChange={(e) => {
                  setOwnerFilter(e.target.value)
                  setLabelFilter('')
                }}
                aria-label="Filter by uploader"
              >
                <option value="">Everyone ({items?.length ?? 0})</option>
                {owners.map(({ owner, count }) => (
                  <option key={owner.id} value={owner.id}>
                    {ownerLabel(owner)} ({count})
                  </option>
                ))}
              </select>
            )}
            {!!labels?.length && (
              <select value={labelFilter} onChange={(e) => setLabelFilter(e.target.value)} aria-label="Filter by label">
                <option value="">
                  {isAll && ownerFilter ? 'All their media' : 'All media'} ({ownerItems?.length ?? 0})
                </option>
                {labels.map((label) => (
                  <option key={labelFilterKey(label)} value={labelFilterKey(label)}>
                    {duplicated(label) && label.owner ? `${label.name} (${ownerLabel(label.owner)})` : label.name} (
                    {label.items.length})
                  </option>
                ))}
              </select>
            )}
            {!isAll && <span className="muted">or drop images and videos anywhere</span>}
          </>
        )}
        <input
          ref={inputRef}
          type="file"
          accept={ACCEPT}
          multiple
          hidden
          onChange={(e) => {
            if (e.target.files) addFiles(e.target.files)
            e.target.value = ''
          }}
        />
      </div>

      {uploads.length > 0 && (
        <ul className="uploads">
          {uploads.map((u) => (
            <li key={u.key} className={u.error ? 'failed' : undefined}>
              <span className="name">{u.error ?? u.name}</span>
              {u.error ? (
                <button className="link" onClick={() => setUploads((list) => list.filter((x) => x.key !== u.key))}>
                  Dismiss
                </button>
              ) : (
                <progress value={u.progress} max={1} />
              )}
            </li>
          ))}
        </ul>
      )}

      {loadError && <p className="error">{loadError}</p>}
      {deleteError && <p className="error">{deleteError}</p>}
      {labelError && <p className="error">{labelError}</p>}
      {sendError && <p className="error">{sendError}</p>}
      {posts.length > 0 && (
        <ul className="posts">
          {posts.map((post) => (
            <li key={post.key} className={post.state === 'failed' ? 'failed' : undefined}>
              <span className="name">{postLine(post)}</span>
              {post.state === 'sent' || post.state === 'failed' ? (
                <button
                  className="link"
                  onClick={() => {
                    queuedAt.current.delete(post.key)
                    setPosts((list) => list.filter((p) => p.key !== post.key))
                  }}
                >
                  Dismiss
                </button>
              ) : undefined}
            </li>
          ))}
        </ul>
      )}
      {filterLabel && visible?.length === 0 && <p className="empty muted">Nothing is labelled “{filterLabel.name}” yet.</p>}
      {items === null && !loadError && <p className="muted">Loading…</p>}
      {items?.length === 0 && uploads.length === 0 && (
        <p className="empty muted">{isAll ? 'Nobody has uploaded anything yet.' : 'Nothing here yet. Upload your first photo or video.'}</p>
      )}

      <ul className="grid">
        {visible?.map((item) => (
          <li key={itemKey(item)}>
            <button
              className={`tile${checked.has(itemKey(item)) ? ' checked' : ''}`}
              onClick={() => (selecting ? toggle(itemKey(item)) : setSelected(item))}
              title={item.owner ? `${item.name} · ${ownerLabel(item.owner)}` : item.name}
              aria-pressed={selecting ? checked.has(itemKey(item)) : undefined}
            >
              {selecting && <span className="check" aria-hidden>{checked.has(itemKey(item)) ? '✓' : ''}</span>}
              {item.owner && <span className={`owner${item.owner.anonymous ? ' anonymous' : ''}`}>{ownerLabel(item.owner)}</span>}
              {item.hasThumbnail ? (
                <img src={`${itemUrl(item)}/thumbnail`} alt={item.name} loading="lazy" />
              ) : (
                <span className="placeholder">{item.kind === 'video' ? '▶' : '🖼'}</span>
              )}
              {item.kind === 'video' && <span className="badge">▶ {item.duration ? formatDuration(item.duration) : ''}</span>}
            </button>
          </li>
        ))}
      </ul>

      {selected && (
        <Lightbox
          label={selected.name}
          index={openIndex}
          total={visible?.length ?? 0}
          onStep={step}
          onClose={() => setSelected(null)}
        >
          {selected.kind === 'image' ? (
            <img src={`${itemUrl(selected)}/content`} alt={selected.name} />
          ) : (
            <video key={selected.id} src={`${itemUrl(selected)}/content`} controls autoPlay playsInline />
          )}
          <figcaption>
            <span>{selected.name}</span>
            {selected.owner && <span>Uploaded by {ownerLabel(selected.owner)}</span>}
            {(!isAll || isSignedIn(selected)) && (
              <span className="chips">
                {labelsOf.get(mediaKeyOf(selected))?.map((name) => (
                  <span key={name} className="chip">
                    {name}
                  </span>
                ))}
                <button className="link" disabled={!labels} onClick={() => setLabelling([itemKey(selected)])}>
                  {labelsOf.has(mediaKeyOf(selected)) ? 'Edit labels' : 'Add label'}
                </button>
              </span>
            )}
            <span className="muted">
              {formatBytes(selected.size)}
              {selected.width && selected.height ? ` · ${selected.width}×${selected.height}` : ''}
              {' · '}
              {new Date(selected.createdAt).toLocaleString()}
            </span>
            <a href={`${itemUrl(selected)}/content`} target="_blank" rel="noreferrer">Open original</a>
            <button className="link danger" onClick={() => remove([selected])}>Delete</button>
          </figcaption>
        </Lightbox>
      )}

      {labelling && labels && labelled.length > 0 && (
        <LabelPicker
          labels={labels ?? []}
          media={labelled}
          canCreate={!isAll}
          error={labelError}
          onApply={applyLabels}
          onClose={() => {
            setLabelling(null)
            setLabelError(undefined)
          }}
        />
      )}
      {posting && chats && postable.length > 0 && (
        <SendPicker
          chats={chats}
          count={postable.length}
          onSend={startPost}
          onClose={() => {
            setPosting(null)
            setSendError(undefined)
          }}
        />
      )}
    </section>
  )
}
