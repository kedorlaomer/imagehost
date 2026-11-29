import { useEffect, useRef, useState, type DragEvent } from 'react'
import { IMAGE_TYPES, MAX_IMAGE_BYTES } from '../shared/media'
import { uploadAnonymously, validate } from './upload'

interface Item {
  key: string
  name: string
  /** Object URL of the local file. The server never hands anonymous uploads back. */
  previewUrl: string
  progress: number
  status: 'uploading' | 'done' | 'failed'
  error?: string
}

const PARALLEL_FILES = 2

export function AnonymousUpload() {
  const [items, setItems] = useState<Item[]>([])
  const [dragging, setDragging] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)
  const urls = useRef<string[]>([])

  useEffect(() => () => urls.current.forEach((url) => URL.revokeObjectURL(url)), [])

  const patch = (key: string, change: Partial<Item>) =>
    setItems((list) => list.map((item) => (item.key === key ? { ...item, ...change } : item)))

  async function addFiles(files: FileList | File[]) {
    const queue = Array.from(files).map((file) => {
      const previewUrl = URL.createObjectURL(file)
      urls.current.push(previewUrl)
      return { file, key: crypto.randomUUID(), previewUrl, error: validate(file, { imagesOnly: true }) }
    })
    setItems((list) => [
      ...queue.map(({ file, key, previewUrl, error }) => ({
        key,
        name: file.name,
        previewUrl,
        progress: 0,
        status: error ? ('failed' as const) : ('uploading' as const),
        error: error ?? undefined,
      })),
      ...list,
    ])

    const pending = queue.filter((q) => !q.error)
    const worker = async () => {
      for (let next = pending.shift(); next; next = pending.shift()) {
        const { file, key } = next
        try {
          await uploadAnonymously(file, (progress) => patch(key, { progress }))
          patch(key, { status: 'done', progress: 1 })
        } catch (e) {
          patch(key, { status: 'failed', error: (e as Error).message })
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

  const uploaded = items.filter((item) => item.status === 'done').length

  return (
    <section
      className={`anonymous${dragging ? ' dragging' : ''}`}
      onDragOver={(e) => {
        e.preventDefault()
        setDragging(true)
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setDragging(false)
      }}
      onDrop={onDrop}
    >
      <h2>Upload without an account</h2>
      <p className="muted">
        Send us images up to {MAX_IMAGE_BYTES / 1024 / 1024} MB. Without an account you can't see or delete them after
        you leave this page.
      </p>
      <button className="secondary" type="button" onClick={() => inputRef.current?.click()}>
        Choose images
      </button>
      <input
        ref={inputRef}
        type="file"
        accept={IMAGE_TYPES.join(',')}
        multiple
        hidden
        onChange={(e) => {
          if (e.target.files) addFiles(e.target.files)
          e.target.value = ''
        }}
      />

      {uploaded > 0 && <p className="notice">{uploaded === 1 ? '1 image' : `${uploaded} images`} uploaded.</p>}

      {items.length > 0 && (
        <ul className="anonymous-list">
          {items.map((item) => (
            <li key={item.key} className={item.status}>
              <img src={item.previewUrl} alt="" />
              <span className="name">{item.error ?? item.name}</span>
              {item.status === 'uploading' && <progress value={item.progress} max={1} />}
              {item.status === 'done' && <span className="state">✓ Uploaded</span>}
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
