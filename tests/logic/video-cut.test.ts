import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { cutBytes, planCut, type RangeReader } from '../../netlify/lib/whatsapp/mp4cut'

// Needs ffmpeg: it makes the videos and judges the result.
const exec = promisify(execFile)
let dir: string
const file = (name: string) => join(dir, name)
const ffmpeg = (...args: string[]) => exec('ffmpeg', ['-v', 'error', '-y', ...args])

const readerOf = (bytes: Buffer): RangeReader => ({
  size: bytes.length,
  async read(start, end) {
    if (start < 0 || end > bytes.length || start > end) throw new Error(`Read outside the file: ${start}-${end} of ${bytes.length}`)
    return bytes.subarray(start, end)
  },
})

async function cut(name: string, limit: number) {
  const reader = readerOf(await readFile(file(name)))
  const plan = await planCut(reader, limit)
  if (!plan) return null
  const parts: Buffer[] = []
  for await (const part of cutBytes(plan, reader, 10_000)) parts.push(part)
  const bytes = Buffer.concat(parts)
  await writeFile(file(`cut-${name}`), bytes)
  return { plan, bytes }
}

async function probe(name: string) {
  const args = ['-v', 'error', '-count_frames', '-show_entries', 'stream=codec_type,nb_read_frames:format=duration', '-of', 'json', file(name)]
  const { streams, format } = JSON.parse((await exec('ffprobe', args)).stdout)
  const frames = (type: string) => Number(streams.find((s: { codec_type: string }) => s.codec_type === type)?.nb_read_frames ?? 0)
  return { duration: Number(format.duration), video: frames('video'), audio: frames('audio') }
}

/** A checksum of every decoded picture. */
async function pictures(name: string): Promise<string[]> {
  const { stdout } = await exec('ffmpeg', ['-v', 'error', '-i', file(name), '-map', '0:v', '-f', 'framemd5', '-'])
  return stdout.split('\n').filter((line) => line && !line.startsWith('#')).map((line) => line.split(',').at(-1)!.trim())
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'imagehost-video-'))
  // 8 seconds at 25 frames, a keyframe every second.
  const input = ['-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=25:duration=8', '-f', 'lavfi', '-i', 'sine=duration=8']
  const encode = ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', '25', '-sc_threshold', '0', '-c:a', 'aac']
  await ffmpeg(...input, ...encode, '-bf', '2', file('film.mp4'))
  await ffmpeg('-i', file('film.mp4'), '-c', 'copy', '-movflags', '+faststart', file('faststart.mp4'))
  await ffmpeg('-i', file('film.mp4'), '-c', 'copy', file('film.mov'))
  await ffmpeg('-i', file('film.mp4'), '-c', 'copy', '-an', file('silent.mp4'))
  await ffmpeg('-i', file('film.mp4'), '-c', 'copy', '-movflags', 'frag_keyframe+empty_moov', file('fragmented.mp4'))
  await ffmpeg('-i', file('film.mp4'), '-c', 'copy', '-vn', file('sound.mp4'))
}, 60_000)
afterAll(() => rm(dir, { recursive: true, force: true }))

describe.each(['film.mp4', 'faststart.mp4', 'film.mov', 'silent.mp4'])('%s cut in half', (name) => {
  it('fits, plays without an error, and shows the same pictures up to a keyframe', async () => {
    const limit = Math.floor((await readFile(file(name))).length / 2)
    const { plan, bytes } = (await cut(name, limit))!
    expect(bytes.length).toBe(plan.size)
    expect(bytes.length).toBeLessThanOrEqual(limit)
    expect(plan.originalDuration).toBeCloseTo(8, 0)

    const [before, after] = [await probe(name), await probe(`cut-${name}`)]
    expect(after.duration).toBeCloseTo(plan.duration, 0)
    expect(after.video).toBe(Math.round(plan.duration * 25))
    expect(after.audio > 0).toBe(before.audio > 0)
    // Nothing on stderr means that ffmpeg decoded everything.
    expect((await exec('ffmpeg', ['-v', 'error', '-i', file(`cut-${name}`), '-f', 'null', '-'])).stderr).toBe('')
    expect(await pictures(`cut-${name}`)).toEqual((await pictures(name)).slice(0, after.video))
  })
})

it('keeps as much as fits', async () => {
  const { length } = await readFile(file('film.mp4'))
  const durations: number[] = []
  for (const share of [0.3, 0.6, 0.9]) durations.push((await cut('film.mp4', Math.floor(length * share)))!.plan.duration)
  expect(durations).toEqual([...durations].sort((a, b) => a - b))
  expect(new Set(durations).size).toBe(3)
  expect(durations.every((d) => Number.isInteger(Math.round(d * 1000) / 1000))).toBe(true)
})

it('starts with what a browser needs to begin playing', async () => {
  const { bytes } = (await cut('film.mp4', Math.floor((await readFile(file('film.mp4'))).length / 2)))!
  const types: string[] = []
  for (let pos = 0; pos < bytes.length; pos += bytes.readUInt32BE(pos)) types.push(bytes.toString('latin1', pos + 4, pos + 8))
  expect(types).toEqual(['ftyp', 'moov', 'mdat'])
})

it.each(['fragmented.mp4', 'sound.mp4'])('leaves %s alone', async (name) => expect(await cut(name, 20_000)).toBeNull())

it('gives up when not even the first second fits, or the file is no video', async () => {
  expect(await cut('film.mp4', 3000)).toBeNull()
  for (const bytes of [Buffer.alloc(0), Buffer.from('not a video at all'), Buffer.alloc(1000, 0xff)]) {
    expect(await planCut(readerOf(bytes), 10)).toBeNull()
  }
  const film = await readFile(file('film.mp4'))
  expect(await planCut(readerOf(film.subarray(0, film.length - 100)), 50_000)).toBeNull()
})
