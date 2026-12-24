import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import type { MediaRecord } from '../shared/media'
import { fileKey } from './unfinishedUploads'
import { discardUpload, uploadFile, validate } from './upload'

export interface UploadItem {
  key: string
  name: string
  progress: number
  /** Stalled, by a dropped connection say, and being retried. */
  interrupted?: boolean
  error?: string
}

export interface Uploads {
  list: UploadItem[]
  add: (files: FileList | File[]) => void
  /** Stops an upload and deletes what has arrived of it. */
  cancel: (key: string) => void
  /** Takes a failed upload off the list. */
  dismiss: (key: string) => void
  /** Hears about every finished upload, while a gallery is there to show it. */
  onUploaded: RefObject<((record: MediaRecord) => void) | null>
}

const PARALLEL_FILES = 2

/**
 * The uploads of the signed-in user. They belong to the app and not to the gallery, since
 * a large one goes on for long enough to look at the other tabs meanwhile.
 */
export function useUploads(userId: string | undefined): Uploads {
  const [list, setList] = useState<UploadItem[]>([])
  const running = useRef(new Map<string, { file: File; abort: AbortController }>())
  const onUploaded = useRef<((record: MediaRecord) => void) | null>(null)

  // Signing out stops the uploads, so nothing ends up in the account signed in to next.
  // What has arrived stays, to go on with after signing in again.
  useEffect(() => {
    const uploads = running.current
    return () => {
      for (const { abort } of uploads.values()) abort.abort()
      uploads.clear()
      setList([])
    }
  }, [userId])

  const dismiss = useCallback((key: string) => setList((uploads) => uploads.filter((u) => u.key !== key)), [])

  const cancel = useCallback(
    (key: string) => {
      const upload = running.current.get(key)
      if (!upload || !userId) return
      upload.abort.abort()
      running.current.delete(key)
      discardUpload(userId, upload.file)
      dismiss(key)
    },
    [userId, dismiss],
  )

  const add = useCallback(
    async (files: FileList | File[]) => {
      if (!userId) return
      const active = new Set([...running.current.values()].map(({ file }) => fileKey(userId, file)))
      const queue = Array.from(files).map((file) => {
        const id = fileKey(userId, file)
        const error = validate(file) ?? (active.has(id) ? `${file.name}: already being uploaded` : null)
        active.add(id)
        return { file, key: crypto.randomUUID(), error, abort: new AbortController() }
      })
      setList((uploads) => [
        ...uploads,
        ...queue.map(({ file, key, error }) => ({ key, name: file.name, progress: 0, error: error ?? undefined })),
      ])
      const patch = (key: string, change: Partial<UploadItem>) =>
        setList((uploads) => uploads.map((u) => (u.key === key ? { ...u, ...change } : u)))

      const pending = queue.filter((q) => !q.error)
      for (const { key, file, abort } of pending) running.current.set(key, { file, abort })
      const worker = async () => {
        for (let next = pending.shift(); next; next = pending.shift()) {
          const { file, key, abort } = next
          try {
            const record = await uploadFile(userId, file, {
              signal: abort.signal,
              onProgress: (progress) => patch(key, { progress }),
              onInterrupted: (interrupted) => patch(key, { interrupted }),
            })
            onUploaded.current?.(record)
            dismiss(key)
          } catch (e) {
            // Cancelled or signed out, which has taken it off the list.
            if (!abort.signal.aborted) patch(key, { error: `${file.name}: ${(e as Error).message}` })
          }
          running.current.delete(key)
        }
      }
      await Promise.all(Array.from({ length: PARALLEL_FILES }, worker))
    },
    [userId, dismiss],
  )

  return { list, add, cancel, dismiss, onUploaded }
}
