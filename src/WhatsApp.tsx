import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type RefObject } from 'react'
import {
  isImportable,
  isRetryable,
  jidLabel,
  whatsAppItemUrl,
  type OutboundMedia,
  type WhatsAppChat,
  type WhatsAppItem,
  type WhatsAppKind,
  type WhatsAppPage,
  type WhatsAppStatus,
} from '../shared/whatsapp'
import { formatBytes } from '../shared/media'
import { ChatPicker, chatName } from './ChatPicker'
import { LabelPicker, type LabelChanges, type PickMedia } from './LabelPicker'
import { Lightbox } from './Lightbox'
import { PostList, PostNote, usePosts } from './Posts'
import { SendPicker } from './SendPicker'
import { labelApi, useLabels } from './labelApi'
import { usePreloadNeighbours } from './preload'
import { videoPreviewOf } from './upload'

/** How often the tab asks for the link status; each ask also keeps the sync connected. */
const POLL_MS = 4000
/** While a sync is running, the media list is reloaded this often. */
const RELOAD_MS = 15_000
/** Imports copy whole files between stores, so only a few run at once. */
const PARALLEL_IMPORTS = 3
/** Stands in for the gallery id of an item not yet in My media while its labels are picked. */
const PLACEHOLDER = 'whatsapp:'
/** A video that hasn't produced a frame by then (a stalled download, say) is given up on. */
const RENDER_TIMEOUT_MS = 20_000

// Videos that came without a thumbnail get one rendered here, from a frame of the video,
// once their tile is on screen. It is shown at once and stored for next time.
const renderedThumbnails = new Map<string, Promise<string | null>>()
let rendering = Promise.resolve()

function renderVideoThumbnail(item: WhatsAppItem): Promise<string | null> {
  let result = renderedThumbnails.get(item.id)
  if (!result) {
    // One at a time: each render loads the start of a video.
    result = rendering.then(async () => {
      try {
        const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Timed out')), RENDER_TIMEOUT_MS))
        const { thumbnail } = await Promise.race([videoPreviewOf(whatsAppItemUrl(item, 'content')), timeout])
        if (!thumbnail) return null
        // Storing it is best-effort; the tile shows it either way.
        void fetch(whatsAppItemUrl(item, 'video-thumbnail'), {
          method: 'PUT',
          credentials: 'same-origin',
          headers: { 'Content-Type': thumbnail.type },
          body: thumbnail,
        }).catch(() => {})
        return URL.createObjectURL(thumbnail)
      } catch {
        return null
      }
    })
    rendering = result.then(() => {})
    renderedThumbnails.set(item.id, result)
  }
  return result
}

/** A thumbnail rendered in the browser for a downloaded video without one, once `ref` is on screen. */
function useVideoThumbnail(item: WhatsAppItem, ref: RefObject<HTMLElement | null>): string | null {
  const [url, setUrl] = useState<string | null>(null)
  const wanted = item.kind === 'video' && item.state === 'ready' && !item.hasThumbnail
  useEffect(() => {
    const element = ref.current
    if (!wanted || !element) return
    let live = true
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((e) => e.isIntersecting)) return
      observer.disconnect()
      void renderVideoThumbnail(item).then((rendered) => live && setUrl(rendered))
    })
    observer.observe(element)
    return () => {
      live = false
      observer.disconnect()
    }
  }, [wanted, item, ref])
  return wanted ? url : null
}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, { credentials: 'same-origin', ...init })
  const body = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(body.error ?? `${init?.method ?? 'GET'} ${path} failed (${res.status})`)
  return body as T
}

const post = <T,>(path: string, body?: unknown) =>
  api<T>(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) })

function formatDuration(seconds: number): string {
  const s = Math.round(seconds)
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

function ago(iso: string): string {
  const minutes = Math.round((Date.now() - Date.parse(iso)) / 60_000)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes} min ago`
  const hours = Math.round(minutes / 60)
  return hours < 24 ? `${hours} h ago` : new Date(iso).toLocaleString()
}

function useStatus(): [WhatsAppStatus | null, string | undefined, () => void] {
  const [status, setStatus] = useState<WhatsAppStatus | null>(null)
  const [error, setError] = useState<string>()
  const load = useCallback(async () => {
    try {
      setStatus(await api<WhatsAppStatus>('/api/whatsapp/status'))
      setError(undefined)
    } catch (e) {
      setError((e as Error).message)
    }
  }, [])
  useEffect(() => {
    load()
    const timer = setInterval(() => document.visibilityState === 'visible' && load(), POLL_MS)
    return () => clearInterval(timer)
  }, [load])
  return [status, error, load]
}

export function WhatsApp() {
  const [status, statusError, reload] = useStatus()

  if (!status) return <section className="whatsapp">{statusError ? <p className="error">{statusError}</p> : <p className="muted">Loading…</p>}</section>
  return (
    <section className="whatsapp">
      {statusError && <p className="error">{statusError}</p>}
      {status.phase === 'unlinked' && <LinkForm status={status} onStarted={reload} />}
      {status.phase === 'pairing' && <Pairing status={status} onCancel={reload} />}
      {status.phase === 'pairing' && status.linkedAt && <Media running={false} linked={false} />}
      {status.phase === 'unlinking' && <p className="muted">Unlinking and deleting your WhatsApp media…</p>}
      {(status.phase === 'linked' || status.phase === 'logged-out') && (
        <>
          <LinkBar status={status} onChange={reload} />
          <Media running={status.running} linked={status.phase === 'linked'} />
        </>
      )}
    </section>
  )
}

function LinkForm({ status, onStarted, relink }: { status: WhatsAppStatus; onStarted: () => void; relink?: boolean }) {
  const [byPhone, setByPhone] = useState(false)
  const [phone, setPhone] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()

  async function start(e: FormEvent) {
    e.preventDefault()
    setBusy(true)
    setError(undefined)
    try {
      await post('/api/whatsapp/link', byPhone ? { phoneNumber: phone } : {})
      onStarted()
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <form className="whatsapp-link" onSubmit={start}>
      {!relink && (
        <>
          <h2>Link WhatsApp</h2>
          <p>
            This site becomes a linked device of your WhatsApp account, like WhatsApp Web. It copies the photos, videos and
            voice messages of your chats, sent and received, and of your contacts’ statuses, and shows them here.
          </p>
          <p className="muted">
            Your full history is requested; how much of it the phone sends is up to WhatsApp. Files over 200 MB are left
            out, except videos, which are cut to their first 200 MB. Only you can see your WhatsApp media. Unlinking deletes
            it all.
          </p>
        </>
      )}
      {status.error && <p className="error">{status.error}</p>}
      <label className="switch">
        <input type="checkbox" checked={byPhone} onChange={(e) => setByPhone(e.target.checked)} />
        Link with phone number instead of QR code
      </label>
      {byPhone && (
        <input
          type="tel"
          inputMode="numeric"
          placeholder="Phone number with country code, e.g. 4915112345678"
          value={phone}
          onChange={(e) => setPhone(e.target.value)}
          required
        />
      )}
      {error && <p className="error">{error}</p>}
      <button type="submit" disabled={busy}>
        {busy ? 'Starting…' : byPhone ? 'Get pairing code' : 'Show QR code'}
      </button>
    </form>
  )
}

function Pairing({ status, onCancel }: { status: WhatsAppStatus; onCancel: () => void }) {
  async function cancel() {
    await post('/api/whatsapp/unlink').catch(() => {})
    onCancel()
  }
  return (
    <div className="whatsapp-link">
      <h2>Link WhatsApp</h2>
      {status.pairingCode ? (
        <>
          <p>
            On your phone, open WhatsApp → Settings → Linked devices → Link a device → <em>Link with phone number instead</em>,
            and enter:
          </p>
          <p className="pairing-code">
            {status.pairingCode.slice(0, 4)}-{status.pairingCode.slice(4)}
          </p>
        </>
      ) : status.qr ? (
        <>
          <p>On your phone, open WhatsApp → Settings → Linked devices → Link a device, and scan this code:</p>
          <div className="qr" dangerouslySetInnerHTML={{ __html: status.qr }} />
          <p className="muted">The code changes every 20 seconds or so; keep this page open.</p>
        </>
      ) : (
        <p className="muted">Connecting to WhatsApp…</p>
      )}
      {status.error && <p className="error">{status.error}</p>}
      <button className="link" onClick={cancel}>
        Cancel
      </button>
    </div>
  )
}

function LinkBar({ status, onChange }: { status: WhatsAppStatus; onChange: () => void }) {
  const [busy, setBusy] = useState(false)
  async function unlink() {
    if (!confirm('Unlink WhatsApp? This logs the device out and deletes all WhatsApp media stored here. Media you imported into your gallery stays.')) return
    setBusy(true)
    try {
      await post('/api/whatsapp/unlink')
    } finally {
      setBusy(false)
      onChange()
    }
  }
  const who = status.me ? `${status.me.name ?? ''} ${jidLabel(status.me.id.replace(/:\d+@/, '@'), {})}`.trim() : 'WhatsApp'

  let activity: string
  let syncing = false
  if (status.phase === 'logged-out') activity = 'This device was removed on the phone. The media below stays until you delete it.'
  else if (status.running) {
    const history = status.historyProgress !== undefined && status.historyProgress < 100
    // Connected with nothing arriving and nothing to download: just keeping watch.
    syncing = history || status.pending > 0
    const parts = [syncing ? 'Syncing' : 'Connected']
    if (history) parts.push(`history ${status.historyProgress}%`)
    if (status.pending) parts.push(`${status.pending} file${status.pending === 1 ? '' : 's'} to download`)
    if (status.waiting) parts.push(`${status.waiting} waiting for your phone`)
    activity = parts.join(' · ')
  } else {
    activity = status.lastSyncAt ? `Last synced ${ago(status.lastSyncAt)}` : 'Waiting for the first sync'
    if (status.pending) activity += ` · ${status.pending} file${status.pending === 1 ? '' : 's'} to download`
    if (status.waiting) activity += ` · ${status.waiting} waiting for your phone`
  }

  return (
    <div className="whatsapp-bar">
      <span>
        <strong>{who}</strong> <span className="muted">· {activity}</span>
        {syncing && <span className="spinner" aria-hidden />}
      </span>
      <button className="link danger" disabled={busy} onClick={unlink}>
        {status.phase === 'logged-out' ? 'Delete everything' : 'Unlink'}
      </button>
      {status.phase === 'logged-out' ? <LinkForm status={status} onStarted={onChange} relink /> : status.error && <p className="error">{status.error}</p>}
    </div>
  )
}

type View = 'statuses' | 'chats'

/** How an item is named in a post. */
const outboundOf = (item: WhatsAppItem): OutboundMedia => ({ id: item.id, month: item.sentAt.slice(0, 7) })

function Media({
  running,
  linked,
}: {
  running: boolean
  /** Whether anything can be posted; the media stays here without a link, too. */
  linked: boolean
}) {
  const [view, setView] = useState<View>('chats')
  const [chat, setChat] = useState('')
  const [kind, setKind] = useState<'' | WhatsAppKind>('')
  const [items, setItems] = useState<WhatsAppItem[] | null>(null)
  const [names, setNames] = useState<Record<string, string>>({})
  const [chats, setChats] = useState<WhatsAppChat[]>([])
  const [pickingChat, setPickingChat] = useState(false)
  const [total, setTotal] = useState(0)
  const [error, setError] = useState<string>()
  const [selected, setSelected] = useState<WhatsAppItem | null>(null)
  const [selecting, setSelecting] = useState(false)
  const [checked, setChecked] = useState<Set<string>>(new Set())
  /** What a running import is up to, e.g. “Adding 3 of 10…”. */
  const [progress, setProgress] = useState<string>()
  const [notice, setNotice] = useState<string>()
  const [importError, setImportError] = useState<string>()
  /** Items whose labels are being edited. */
  const [labelling, setLabelling] = useState<WhatsAppItem[] | null>(null)
  /** The item a chat is being picked for. */
  const [posting, setPosting] = useState<WhatsAppItem | null>(null)
  const posts = usePosts()
  const { labels, error: labelError, setError: setLabelError, run } = useLabels()
  const query = `view=${view}${chat && view === 'chats' ? `&chat=${encodeURIComponent(chat)}` : ''}${kind ? `&kind=${kind}` : ''}`
  const loaded = useRef(0)

  const load = useCallback(
    async (more = false) => {
      try {
        const offset = more ? loaded.current : 0
        const page = await api<WhatsAppPage>(`/api/whatsapp/media?${query}&offset=${offset}`)
        loaded.current = offset + page.items.length
        setItems((list) => (more ? [...(list ?? []), ...page.items] : page.items))
        setNames((n) => ({ ...(more ? n : {}), ...page.names }))
        if (page.chats) setChats(page.chats)
        setTotal(page.total)
        setError(undefined)
      } catch (e) {
        setError((e as Error).message)
      }
    },
    [query],
  )

  useEffect(() => {
    setItems(null)
    setChecked(new Set())
    load()
  }, [load])

  // While syncing, new media keeps arriving; refresh the first page now and then.
  useEffect(() => {
    if (!running) return
    const timer = setInterval(() => loaded.current <= 120 && document.visibilityState === 'visible' && load(), RELOAD_MS)
    return () => clearInterval(timer)
  }, [running, load])

  const update = (item: WhatsAppItem) => {
    setItems((list) => list?.map((i) => (i.id === item.id ? item : i)) ?? null)
    setSelected(item)
  }

  /** Flips the open item to the next or the previous one on screen, for the lightbox. */
  function step(delta: 1 | -1) {
    if (!selected) return
    const next = items?.[items.findIndex((i) => i.id === selected.id) + delta]
    if (next) setSelected(next)
  }

  const chatShown = chats.find((c) => c.jid === chat)
  const checkedItems = items?.filter((item) => checked.has(item.id)) ?? []
  const toImport = checkedItems.filter((item) => !item.importedAs)

  function toggle(id: string) {
    setChecked((set) => {
      const next = new Set(set)
      if (!next.delete(id)) next.add(id)
      return next
    })
  }

  function stopSelecting() {
    setSelecting(false)
    setChecked(new Set())
  }

  /**
   * Copies the items that aren't in My media yet, a few at a time. Returns the gallery id
   * of every item that is there now, and how many could not be copied (reported in
   * `importError`).
   */
  async function importItems(targets: WhatsAppItem[]): Promise<{ mediaIds: Map<string, string>; failed: number }> {
    const mediaIds = new Map(targets.flatMap((item) => (item.importedAs ? [[item.id, item.importedAs] as const] : [])))
    const queue = targets.filter((item) => !item.importedAs)
    const total = queue.length
    const errors: string[] = []
    let done = 0
    setImportError(undefined)
    setNotice(undefined)
    const worker = async () => {
      for (let item = queue.shift(); item; item = queue.shift()) {
        const { id } = item
        try {
          const record = await post<{ id: string }>(whatsAppItemUrl(item, 'import'))
          mediaIds.set(id, record.id)
          setItems((list) => list?.map((i) => (i.id === id ? { ...i, importedAs: record.id } : i)) ?? null)
          setSelected((s) => (s?.id === id ? { ...s, importedAs: record.id } : s))
        } catch (e) {
          errors.push((e as Error).message)
        }
        setProgress(`Adding ${++done} of ${total}…`)
      }
    }
    if (total > 0) {
      setProgress(`Adding 0 of ${total}…`)
      await Promise.all(Array.from({ length: PARALLEL_IMPORTS }, worker))
      setProgress(undefined)
    }
    if (errors.length > 0) {
      const what = errors.length === 1 ? '1 item' : `${errors.length} items`
      setImportError(`Could not add ${what} to My media: ${[...new Set(errors)].join('; ')}`)
    }
    return { mediaIds, failed: errors.length }
  }

  async function addToMyMedia() {
    const { mediaIds, failed } = await importItems(checkedItems)
    const added = toImport.length - failed
    if (added > 0) setNotice(`Added ${added === 1 ? '1 item' : `${added} items`} to My media.`)
    // What failed stays selected, ready for another try.
    if (failed === 0) stopSelecting()
    else setChecked(new Set(checkedItems.filter((item) => !mediaIds.has(item.id)).map((item) => item.id)))
  }

  // Labels belong to gallery media, so the picker works on the items' copies in My media.
  // An item not copied yet stands in under a placeholder id that no label carries, and is
  // copied when labels are applied.
  const labellingIds = useMemo(() => labelling?.map((item) => item.importedAs ?? `${PLACEHOLDER}${item.id}`) ?? [], [labelling])
  const labelsOf = useMemo(() => {
    const byMedia = new Map<string, string[]>()
    for (const label of labels ?? []) {
      for (const { mediaId } of label.items) byMedia.set(mediaId, [...(byMedia.get(mediaId) ?? []), label.name])
    }
    return byMedia
  }, [labels])

  async function applyLabels(targets: WhatsAppItem[], { changes, create }: LabelChanges) {
    setLabelError(undefined)
    // Taking labels off needs no copies; anything else labels every target.
    let mediaIds = new Map<string, string>()
    const wantsAdd = changes.some(({ add }) => add.length > 0)
    if (create.length || wantsAdd) {
      const result = await importItems(targets)
      // Labels are applied all or nothing, so the dialog stays open for another try.
      if (result.failed > 0) return
      mediaIds = result.mediaIds
    }
    const real = (media: PickMedia[]) => media.map(({ id }) => (id.startsWith(PLACEHOLDER) ? mediaIds.get(id.slice(PLACEHOLDER.length))! : id))
    for (const { label, add, remove } of changes) {
      const result = await run(() => labelApi.items(label.id, { add: real(add), remove: real(remove) }))
      if (!result) return
    }
    for (const name of create) {
      if (!(await run(() => labelApi.create({ name, mediaIds: targets.map((item) => mediaIds.get(item.id)!) })))) return
    }
    setLabelling(null)
    if (selecting) stopSelecting()
  }

  return (
    <>
      <div className="toolbar">
        {selecting ? (
          <>
            <button disabled={!!progress || toImport.length === 0} onClick={addToMyMedia}>
              {progress ?? `Add ${toImport.length || ''} to My media`}
            </button>
            <button className="secondary" disabled={!!progress || checked.size === 0 || !labels} onClick={() => setLabelling(checkedItems)}>
              Label…
            </button>
            <button className="link" disabled={!!progress} onClick={stopSelecting}>
              Cancel
            </button>
            <span className="muted">
              {checked.size} selected
              {checked.size > toImport.length && ` · ${checked.size - toImport.length} already in My media`}
            </span>
          </>
        ) : (
          <>
            <nav className="tabs" aria-label="WhatsApp view">
              <button className={view === 'chats' ? 'active' : undefined} onClick={() => setView('chats')}>
                Chats
              </button>
              <button className={view === 'statuses' ? 'active' : undefined} onClick={() => setView('statuses')}>
                Statuses
              </button>
            </nav>
            {view === 'chats' && (
              <button className="secondary chat-filter" aria-haspopup="dialog" onClick={() => setPickingChat(true)}>
                <span className="name">{chat ? (chatShown ? chatName(chatShown) : jidLabel(chat, names)) : 'All chats'}</span>
                <span aria-hidden="true">▾</span>
              </button>
            )}
            <select value={kind} onChange={(e) => setKind(e.target.value as '' | WhatsAppKind)} aria-label="Filter by kind">
              <option value="">Photos, videos and audio</option>
              <option value="image">Photos</option>
              <option value="video">Videos</option>
              <option value="audio">Audio</option>
            </select>
            {items && <span className="muted">{total} item{total === 1 ? '' : 's'}</span>}
            {items?.some(isImportable) && (
              <button className="secondary" onClick={() => setSelecting(true)}>
                Select
              </button>
            )}
          </>
        )}
      </div>

      {error && <p className="error">{error}</p>}
      {notice && <p className="notice">{notice}</p>}
      <PostList posts={posts} />
      {importError && !labelling && <p className="error">{importError}</p>}
      {labelError && !labelling && <p className="error">{labelError}</p>}
      {items === null && !error && <p className="muted">Loading…</p>}
      {items?.length === 0 && (
        <p className="empty muted">
          {view === 'statuses'
            ? 'None of your contacts has posted a photo or video status in the last 24 hours.'
            : running
              ? 'Nothing yet. Media appears here as your phone sends the history.'
              : 'No media here.'}
        </p>
      )}

      <ul className="grid">
        {items?.map((item) => (
          <li key={item.id}>
            <Tile
              item={item}
              names={names}
              selecting={selecting}
              checked={checked.has(item.id)}
              onOpen={() => (selecting ? isImportable(item) && toggle(item.id) : setSelected(item))}
            />
          </li>
        ))}
      </ul>
      {items && items.length < total && (
        <p className="center">
          <button className="secondary" onClick={() => load(true)}>
            Show more
          </button>
        </p>
      )}

      {selected && (
        <Viewer
          item={selected}
          items={items ?? []}
          names={names}
          index={items?.findIndex((i) => i.id === selected.id) ?? -1}
          onStep={step}
          onClose={() => setSelected(null)}
          onChange={update}
          labelNames={selected.importedAs ? labelsOf.get(selected.importedAs) : undefined}
          onLabel={labels ? () => setLabelling([selected]) : undefined}
          onSend={linked ? () => setPosting(selected) : undefined}
          posts={posts}
        />
      )}

      {pickingChat && (
        <ChatPicker
          chats={chats}
          current={chat}
          onPick={(jid) => {
            setChat(jid)
            setPickingChat(false)
          }}
          onClose={() => setPickingChat(false)}
        />
      )}

      {posting && (
        <SendPicker
          chats={chats}
          count={1}
          caption={posting.caption}
          captionable={posting.kind !== 'audio'}
          onSend={(jid, message) => {
            const to = chats.find((c) => c.jid === jid)
            setPosting(null)
            void posts.start(jid, to && chatName(to), [outboundOf(posting)], message)
          }}
          onClose={() => setPosting(null)}
        />
      )}

      {labelling && labels && (
        <LabelPicker
          labels={labels}
          media={labellingIds.map((id) => ({ id }))}
          error={importError ?? labelError}
          onApply={(changes) => applyLabels(labelling, changes)}
          onClose={() => {
            setLabelling(null)
            setLabelError(undefined)
            setImportError(undefined)
          }}
        />
      )}
    </>
  )
}

const STATE_LABELS: Partial<Record<WhatsAppItem['state'], string>> = {
  pending: 'Downloading…',
  waiting: 'Waiting for phone',
  unavailable: 'Unavailable',
  'too-large': 'Over 200 MB',
  failed: 'Failed',
}

/** The tile badge: view-once media gets its own, since it isn't unavailable as such. */
const stateLabel = (item: WhatsAppItem) => (item.reason === 'view-once' ? 'View once' : STATE_LABELS[item.state])

/** Why an item isn't here, for the viewer. */
function whyMissing(item: WhatsAppItem): string | undefined {
  if (item.state === 'waiting') {
    const since = item.waitingSince ? ` since ${new Date(item.waitingSince).toLocaleString()}` : ''
    return `No longer on WhatsApp’s servers. Your phone has been asked to upload it again${since}, and is asked every hour for a week, so keep it online.`
  }
  if (item.state !== 'unavailable' && item.state !== 'failed') return undefined
  switch (item.reason) {
    case 'view-once':
      return 'View once: WhatsApp only shows this on your phone.'
    case 'no-key':
      return 'WhatsApp didn’t send what’s needed to download this.'
    case 'not-on-phone':
      return 'No longer on WhatsApp’s servers, and your phone doesn’t have it either.'
    case 'no-answer':
      return 'No longer on WhatsApp’s servers, and your phone didn’t answer for a week.'
    default:
      return item.state === 'unavailable' ? 'No longer on WhatsApp’s servers.' : 'The download failed.'
  }
}

function Tile({
  item,
  names,
  selecting,
  checked,
  onOpen,
}: {
  item: WhatsAppItem
  names: Record<string, string>
  selecting: boolean
  checked: boolean
  onOpen: () => void
}) {
  const from = item.fromMe ? 'You' : jidLabel(item.sender ?? item.chat, names)
  const where = item.isStatus || item.chat === item.sender ? '' : ` · ${jidLabel(item.chat, names)}`
  // Only what can go into My media can be selected: downloaded photos and videos.
  const selectable = isImportable(item)
  const classes = ['tile', item.state !== 'ready' && 'unready', checked && 'checked', selecting && !selectable && 'unselectable']
  const ref = useRef<HTMLButtonElement>(null)
  const rendered = useVideoThumbnail(item, ref)
  return (
    <button
      ref={ref}
      className={classes.filter(Boolean).join(' ')}
      onClick={onOpen}
      title={`${from}${where} · ${new Date(item.sentAt).toLocaleString()}${selecting && !selectable ? ' · can’t be added to My media' : ''}`}
      aria-pressed={selecting && selectable ? checked : undefined}
      aria-disabled={selecting && !selectable ? true : undefined}
    >
      {selecting && selectable && (
        <span className="check" aria-hidden>
          {checked ? '✓' : ''}
        </span>
      )}
      {item.importedAs && <span className="badge imported" title="In My media">✓ My media</span>}
      {item.hasThumbnail ? (
        <img src={whatsAppItemUrl(item, 'thumbnail')} alt="" loading="lazy" />
      ) : rendered ? (
        <img src={rendered} alt="" />
      ) : (
        <span className="placeholder">{item.kind === 'audio' ? (item.voice ? '🎤' : '♪') : item.kind === 'video' ? '▶' : '��'}</span>
      )}
      <span className="owner">
        {from}
        {where}
      </span>
      {stateLabel(item) ? (
        <span className="badge state">{stateLabel(item)}</span>
      ) : (
        item.kind !== 'image' && (
          <span className="badge">
            {item.kind === 'video' ? '▶' : '♪'} {item.duration ? formatDuration(item.duration) : ''}
            {item.cut ? ' ✂' : ''}
          </span>
        )
      )}
    </button>
  )
}

function Viewer({
  item,
  items,
  names,
  index,
  onStep,
  onClose,
  onChange,
  labelNames,
  onLabel,
  onSend,
  posts,
}: {
  item: WhatsAppItem
  /** Everything the lightbox can flip to; the ones next to `item` are loaded ahead of a swipe. */
  items: WhatsAppItem[]
  names: Record<string, string>
  /** Which of `items` is open, for flipping through them. */
  index: number
  onStep: (delta: 1 | -1) => void
  onClose: () => void
  onChange: (item: WhatsAppItem) => void
  /** Labels of the item's copy in My media. */
  labelNames?: string[]
  /** Opens the label picker; absent until the labels have loaded. */
  onLabel?: () => void
  /** Opens the picker of a chat to send the item to; absent without a link. */
  onSend?: () => void
  posts: ReturnType<typeof usePosts>
}) {
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string>()
  const content = whatsAppItemUrl(item, 'content')
  const importable = isImportable(item)

  // Only a downloaded item can be shown at all, so the others have nothing to ask for.
  usePreloadNeighbours(items, index, (neighbour) =>
    neighbour.state === 'ready' ? { url: whatsAppItemUrl(neighbour, 'content'), kind: neighbour.kind } : null,
  )

  async function retry() {
    setBusy(true)
    try {
      await post(whatsAppItemUrl(item, 'retry'))
      setMessage('Asked for it again. If WhatsApp no longer has it, the phone is asked to upload it, so keep the phone online.')
      onChange({ ...item, state: 'pending' })
    } catch (e) {
      setMessage((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  async function importIt() {
    setBusy(true)
    try {
      const record = await post<{ id: string }>(whatsAppItemUrl(item, 'import'))
      onChange({ ...item, importedAs: record.id })
      setMessage('Added to My media.')
    } catch (e) {
      setMessage((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const from = item.fromMe ? 'You' : jidLabel(item.sender ?? item.chat, names)
  return (
    <Lightbox label="WhatsApp media" index={index} total={items.length} onStep={onStep} onClose={onClose}>
      {item.state === 'ready' ? (
        item.kind === 'image' ? (
          <img src={content} alt={item.caption ?? ''} />
        ) : item.kind === 'video' ? (
          <video src={content} controls autoPlay playsInline />
        ) : (
          <audio src={content} controls autoPlay />
        )
      ) : item.hasThumbnail ? (
        <img src={whatsAppItemUrl(item, 'thumbnail')} alt="" className="preview" />
      ) : null}
      <figcaption>
        <span>
          {from}
          {item.isStatus ? ' · status' : item.chat !== item.sender && !item.fromMe ? ` in ${jidLabel(item.chat, names)}` : item.fromMe ? ` to ${jidLabel(item.chat, names)}` : ''}
        </span>
        {item.caption && <span className="caption">{item.caption}</span>}
        <span className="muted">
          {new Date(item.sentAt).toLocaleString()}
          {item.size ? ` · ${formatBytes(item.size)}` : ''}
          {item.width && item.height ? ` · ${item.width}×${item.height}` : ''}
          {item.revoked ? ' · deleted by the sender' : ''}
        </span>
        {item.cut && (
          <span className="muted">
            Cut to {formatDuration(item.duration ?? 0)} of {formatDuration(item.cut.originalDuration)} ({formatBytes(item.cut.originalSize)} in
            full) to stay under 200 MB.
          </span>
        )}
        {item.state === 'pending' && <span className="muted">Not downloaded yet.</span>}
        {item.state === 'too-large' && <span className="muted">Over 200 MB and not a video that can be cut, so it wasn’t stored.</span>}
        {whyMissing(item) && (
          <span>
            {whyMissing(item)}{' '}
            {isRetryable(item) && (
              <button className="link" disabled={busy} onClick={retry}>
                Try again
              </button>
            )}
          </span>
        )}
        {item.state === 'ready' && (
          <a href={content} target="_blank" rel="noreferrer">
            Open original
          </a>
        )}
        {importable &&
          (item.importedAs ? (
            <span className="muted">In My media</span>
          ) : (
            <button className="link" disabled={busy} onClick={importIt}>
              Add to My media
            </button>
          ))}
        {importable && (
          <span className="chips">
            {labelNames?.map((name) => (
              <span key={name} className="chip">
                {name}
              </span>
            ))}
            <button className="link" disabled={busy || !onLabel} onClick={onLabel}>
              {labelNames?.length ? 'Edit labels' : 'Add label'}
            </button>
          </span>
        )}
        {item.state === 'ready' && onSend && (
          <button className="link" onClick={onSend}>
            Send to WhatsApp…
          </button>
        )}
        <PostNote posts={posts} media={outboundOf(item)} />
        {message && <span className="notice">{message}</span>}
      </figcaption>
    </Lightbox>
  )
}

