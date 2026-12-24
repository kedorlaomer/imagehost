import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Label } from '../../shared/labels'
import type { MediaRecord } from '../../shared/media'
import { call, type Person } from './site'

/** A 1x1 WebP. */
export const THUMBNAIL = Buffer.from('UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoBAAEAAwA0JaQAA3AA/vuUAAA=', 'base64')

/** Bytes that differ everywhere, so that a wrong offset shows. */
export function someBytes(size: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(size)
  for (let i = 0, x = 1; i < size; i++) {
    x = (x * 48271) % 2147483647
    bytes[i] = x
  }
  return bytes
}

/** A real video of noise, which hardly compresses: some 26 MB a second, a keyframe each. */
export function largeVideo(seconds: number): Uint8Array<ArrayBuffer> {
  const dir = mkdtempSync(join(tmpdir(), 'imagehost-large-'))
  try {
    const file = join(dir, 'large.mov')
    const noise = `nullsrc=s=1280x720:r=25:d=${seconds},geq=random(1)*255:128:128`
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', noise, '-c:v', 'mpeg4', '-q:v', '1', '-g', '25', '-b:v', '240M', '-maxrate', '260M', '-bufsize', '60M', file])
    return Uint8Array.from(readFileSync(file))
  } finally {
    rmSync(dir, { recursive: true })
  }
}

/** How many pictures a video holds, by reading all of it. */
export function pictureCount(video: Uint8Array): number {
  const args = ['-v', 'error', '-count_packets', '-show_entries', 'stream=nb_read_packets', '-of', 'csv=p=0', '-']
  return parseInt(String(execFileSync('ffprobe', args, { input: video })), 10)
}

export const readBytes = async (res: Response) => Buffer.from(await res.arrayBuffer())

interface FileOptions {
  name?: string
  type?: string
  bytes?: Uint8Array<ArrayBuffer>
  thumbnail?: boolean
}

export const putChunk = (person: Person | null, id: string, index: number, body: Uint8Array<ArrayBuffer>) =>
  call(person, 'PUT', `/api/uploads/${id}/chunks/${index}`, { body })

/** Uploads a file the way the browser does and returns its record. */
export async function upload(person: Person, options: FileOptions = {}): Promise<MediaRecord> {
  const { name = 'photo.jpg', type = 'image/jpeg', bytes = someBytes(100), thumbnail = true } = options
  const created = await call(person, 'POST', '/api/uploads', { json: { name, type, size: bytes.length, width: 64, height: 48 } })
  if (created.status !== 201) throw new Error(`upload failed: ${created.status} ${await created.text()}`)
  const { id, chunkSize, chunkCount } = await created.json()
  if (thumbnail) {
    await call(person, 'PUT', `/api/uploads/${id}/thumbnail`, { body: THUMBNAIL, headers: { 'content-type': 'image/webp' } })
  }
  for (let i = 0; i < chunkCount; i++) await putChunk(person, id, i, bytes.slice(i * chunkSize, (i + 1) * chunkSize))
  const done = await call(person, 'POST', `/api/uploads/${id}/complete`)
  if (done.status !== 200) throw new Error(`completing failed: ${done.status} ${await done.text()}`)
  return done.json()
}

/** Uploads an image without an account and returns its id. */
export async function uploadAnonymously(bytes = someBytes(100)): Promise<string> {
  const created = await call(null, 'POST', '/api/anonymous/uploads', { json: { name: 'anon.jpg', type: 'image/jpeg', size: bytes.length } })
  const { id, uploadToken } = await created.json()
  const headers = { 'x-upload-token': uploadToken }
  await call(null, 'PUT', `/api/anonymous/uploads/${id}/chunks/0`, { body: bytes, headers })
  const done = await call(null, 'POST', `/api/anonymous/uploads/${id}/complete`, { headers })
  if (done.status !== 200) throw new Error(`completing failed: ${done.status}`)
  return id
}

export async function mediaIds(person: Person): Promise<string[]> {
  const { items } = await (await call(person, 'GET', '/api/media')).json()
  return items.map((item: MediaRecord) => item.id)
}

export async function createLabel(person: Person, name: string, mediaIds: string[] = []): Promise<Label> {
  const res = await call(person, 'POST', '/api/labels', { json: { name, mediaIds } })
  if (res.status !== 201) throw new Error(`creating a label failed: ${res.status} ${await res.text()}`)
  return res.json()
}

export async function labelsOf(person: Person): Promise<Label[]> {
  return (await (await call(person, 'GET', '/api/labels')).json()).labels
}

export async function publish(person: Person, labelId: string, kind: 'feed' | 'album', json: object = {}) {
  const res = await call(person, 'PUT', `/api/labels/${labelId}/publications/${kind}`, { json })
  if (res.status !== 200) throw new Error(`publishing failed: ${res.status} ${await res.text()}`)
  return ((await res.json()) as Label)[kind]!
}
