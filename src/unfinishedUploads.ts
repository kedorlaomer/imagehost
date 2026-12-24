import { UNFINISHED_UPLOAD_MS } from '../shared/media'

// Which uploads this browser started and hasn't finished, so that choosing the same file
// again goes on with its upload. A file is recognized by its name, size and modification
// date. Storage may be full or switched off; then an upload just can't be resumed.

const PREFIX = 'upload:'

export const fileKey = (userId: string, file: File) =>
  `${PREFIX}${userId}:${file.size}:${file.lastModified}:${file.name}`

interface Entry {
  id: string
  startedAt: number
}

function read(key: string): Entry | null {
  try {
    return JSON.parse(localStorage.getItem(key) ?? 'null') as Entry | null
  } catch {
    return null
  }
}

export const unfinishedUpload = (key: string): string | undefined => read(key)?.id

export function rememberUpload(key: string, id: string): void {
  try {
    // The server has deleted the ones this old, so there is nothing to go on with.
    for (const other of Object.keys(localStorage).filter((k) => k.startsWith(PREFIX))) {
      if (Date.now() - (read(other)?.startedAt ?? 0) > UNFINISHED_UPLOAD_MS) localStorage.removeItem(other)
    }
    localStorage.setItem(key, JSON.stringify({ id, startedAt: Date.now() } satisfies Entry))
  } catch {
    // Not resumable, but it still uploads.
  }
}

export function forgetUpload(key: string): void {
  try {
    localStorage.removeItem(key)
  } catch {
    // Nothing was stored either.
  }
}
