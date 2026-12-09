import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import {
  jidLabel,
  whatsAppItemUrl,
  type WhatsAppChat,
  type WhatsAppItem,
  type WhatsAppKind,
  type WhatsAppPage,
  type WhatsAppStatus,
} from '../shared/whatsapp'

/** How often the tab asks for the link status; each ask also keeps the sync connected. */
const POLL_MS = 4000
/** While a sync is running, the media list is reloaded this often. */
const RELOAD_MS = 15_000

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

function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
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
      {status.phase === 'pairing' && status.linkedAt && <Media running={false} />}
      {status.phase === 'unlinking' && <p className="muted">Unlinking and deleting your WhatsApp media…</p>}
      {(status.phase === 'linked' || status.phase === 'logged-out') && (
        <>
          <LinkBar status={status} onChange={reload} />
          <Media running={status.running} />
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
  if (status.phase === 'logged-out') activity = 'This device was removed on the phone. The media below stays until you delete it.'
  else if (status.running) {
    const parts = ['Syncing']
    if (status.historyProgress !== undefined && status.historyProgress < 100) parts.push(`history ${status.historyProgress}%`)
    if (status.pending) parts.push(`${status.pending} file${status.pending === 1 ? '' : 's'} to download`)
    activity = parts.join(' · ')
  } else {
    activity = status.lastSyncAt ? `Last synced ${ago(status.lastSyncAt)}` : 'Waiting for the first sync'
    if (status.pending) activity += ` · ${status.pending} file${status.pending === 1 ? '' : 's'} to download`
  }

  return (
    <div className="whatsapp-bar">
      <span>
        <strong>{who}</strong> <span className="muted">· {activity}</span>
        {status.running && <span className="spinner" aria-hidden />}
      </span>
      <button className="link danger" disabled={busy} onClick={unlink}>
        {status.phase === 'logged-out' ? 'Delete everything' : 'Unlink'}
      </button>
      {status.phase === 'logged-out' ? <LinkForm status={status} onStarted={onChange} relink /> : status.error && <p className="error">{status.error}</p>}
    </div>
  )
}

type View = 'statuses' | 'chats'

function Media({ running }: { running: boolean }) {
  const [view, setView] = useState<View>('chats')
  const [chat, setChat] = useState('')
  const [kind, setKind] = useState<'' | WhatsAppKind>('')
  const [items, setItems] = useState<WhatsAppItem[] | null>(null)
  const [names, setNames] = useState<Record<string, string>>({})
  const [chats, setChats] = useState<WhatsAppChat[]>([])
  const [total, setTotal] = useState(0)
  const [error, setError] = useState<string>()
  const [selected, setSelected] = useState<WhatsAppItem | null>(null)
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

  return (
    <>
      <div className="toolbar">
        <nav className="tabs" aria-label="WhatsApp view">
          <button className={view === 'chats' ? 'active' : undefined} onClick={() => setView('chats')}>
            Chats
          </button>
          <button className={view === 'statuses' ? 'active' : undefined} onClick={() => setView('statuses')}>
            Statuses
          </button>
        </nav>
        {view === 'chats' && (
          <select value={chat} onChange={(e) => setChat(e.target.value)} aria-label="Filter by chat">
            <option value="">All chats</option>
            {chats.map((c) => (
              <option key={c.jid} value={c.jid}>
                {c.name || jidLabel(c.jid, {})} ({c.count})
              </option>
            ))}
          </select>
        )}
        <select value={kind} onChange={(e) => setKind(e.target.value as '' | WhatsAppKind)} aria-label="Filter by kind">
          <option value="">Photos, videos and audio</option>
          <option value="image">Photos</option>
          <option value="video">Videos</option>
          <option value="audio">Audio</option>
        </select>
        {items && <span className="muted">{total} item{total === 1 ? '' : 's'}</span>}
      </div>

      {error && <p className="error">{error}</p>}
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
            <Tile item={item} names={names} onOpen={() => setSelected(item)} />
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

      {selected && <Viewer item={selected} names={names} onClose={() => setSelected(null)} onChange={update} />}
    </>
  )
}

const STATE_LABELS: Partial<Record<WhatsAppItem['state'], string>> = {
  pending: 'Downloading…',
  unavailable: 'Unavailable',
  'too-large': 'Over 200 MB',
  failed: 'Failed',
}

function Tile({ item, names, onOpen }: { item: WhatsAppItem; names: Record<string, string>; onOpen: () => void }) {
  const from = item.fromMe ? 'You' : jidLabel(item.sender ?? item.chat, names)
  const where = item.isStatus || item.chat === item.sender ? '' : ` · ${jidLabel(item.chat, names)}`
  return (
    <button className={`tile${item.state === 'ready' ? '' : ' unready'}`} onClick={onOpen} title={`${from}${where} · ${new Date(item.sentAt).toLocaleString()}`}>
      {item.hasThumbnail ? (
        <img src={whatsAppItemUrl(item, 'thumbnail')} alt="" loading="lazy" />
      ) : (
        <span className="placeholder">{item.kind === 'audio' ? (item.voice ? '🎤' : '♪') : item.kind === 'video' ? '▶' : '��'}</span>
      )}
      <span className="owner">
        {from}
        {where}
      </span>
      {STATE_LABELS[item.state] ? (
        <span className="badge state">{STATE_LABELS[item.state]}</span>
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
  names,
  onClose,
  onChange,
}: {
  item: WhatsAppItem
  names: Record<string, string>
  onClose: () => void
  onChange: (item: WhatsAppItem) => void
}) {
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string>()
  const content = whatsAppItemUrl(item, 'content')
  const importable = item.state === 'ready' && item.kind !== 'audio'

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
    <div className="lightbox" role="dialog" aria-label="WhatsApp media" onClick={onClose}>
      <figure onClick={(e) => e.stopPropagation()}>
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
          {(item.state === 'failed' || item.state === 'unavailable') && (
            <span>
              {item.state === 'unavailable' ? 'No longer on WhatsApp’s servers.' : 'The download failed.'}{' '}
              <button className="link" disabled={busy} onClick={retry}>
                Try again
              </button>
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
          {message && <span className="notice">{message}</span>}
        </figcaption>
      </figure>
      <button className="close" aria-label="Close" onClick={onClose}>
        ×
      </button>
    </div>
  )
}
