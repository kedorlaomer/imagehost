import { useCallback, useEffect, useRef, useState, type DragEvent } from 'react'
import { IMAGE_TYPES, VIDEO_TYPES, type MediaRecord } from '../shared/media'
import { uploadFile, validate } from './upload'

interface UploadItem {
  key: string
  name: string
  progress: number
  error?: string
}

const ACCEPT = [...IMAGE_TYPES, ...VIDEO_TYPES].join(',')
const PARALLEL_FILES = 2

function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

function formatDuration(seconds: number): string {
  const s = Math.round(seconds)
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

export function Gallery() {
  const [items, setItems] = useState<MediaRecord[] | null>(null)
  const [loadError, setLoadError] = useState<string>()
  const [uploads, setUploads] = useState<UploadItem[]>([])
  const [selected, setSelected] = useState<MediaRecord | null>(null)
  const [dragging, setDragging] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/media', { credentials: 'same-origin' })
      if (!res.ok) throw new Error(`Could not load your media (${res.status})`)
      setItems((await res.json()).items)
      setLoadError(undefined)
    } catch (e) {
      setLoadError((e as Error).message)
    }
  }, [])

  useEffect(() => {
    load()
  }, [load])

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

  function onDrop(e: DragEvent) {
    e.preventDefault()
    setDragging(false)
    if (e.dataTransfer.files.length) addFiles(e.dataTransfer.files)
  }

  return (
    <section
      className={`gallery${dragging ? ' dragging' : ''}`}
      onDragOver={(e) => {
        e.preventDefault()
        setDragging(true)
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setDragging(false)
      }}
      onDrop={onDrop}
    >
      <div className="toolbar">
        <button onClick={() => inputRef.current?.click()}>Upload</button>
        <span className="muted">or drop images and videos anywhere</span>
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
      {items === null && !loadError && <p className="muted">Loading…</p>}
      {items?.length === 0 && uploads.length === 0 && <p className="empty muted">Nothing here yet. Upload your first photo or video.</p>}

      <ul className="grid">
        {items?.map((item) => (
          <li key={item.id}>
            <button className="tile" onClick={() => setSelected(item)} title={item.name}>
              {item.hasThumbnail ? (
                <img src={`/api/media/${item.id}/thumbnail`} alt={item.name} loading="lazy" />
              ) : (
                <span className="placeholder">{item.kind === 'video' ? '▶' : '🖼'}</span>
              )}
              {item.kind === 'video' && <span className="badge">▶ {item.duration ? formatDuration(item.duration) : ''}</span>}
            </button>
          </li>
        ))}
      </ul>

      {selected && (
        <div className="lightbox" role="dialog" aria-label={selected.name} onClick={() => setSelected(null)}>
          <figure onClick={(e) => e.stopPropagation()}>
            {selected.kind === 'image' ? (
              <img src={`/api/media/${selected.id}/content`} alt={selected.name} />
            ) : (
              <video src={`/api/media/${selected.id}/content`} controls autoPlay playsInline />
            )}
            <figcaption>
              <span>{selected.name}</span>
              <span className="muted">
                {formatBytes(selected.size)}
                {selected.width && selected.height ? ` · ${selected.width}×${selected.height}` : ''}
                {' · '}
                {new Date(selected.createdAt).toLocaleString()}
              </span>
              <a href={`/api/media/${selected.id}/content`} target="_blank" rel="noreferrer">Open original</a>
            </figcaption>
          </figure>
          <button className="close" aria-label="Close" onClick={() => setSelected(null)}>×</button>
        </div>
      )}
    </section>
  )
}
