// Cuts an MP4 or QuickTime file at a keyframe so that it fits a byte limit, without
// re-encoding. The sample tables are rewritten to describe only the samples before
// the cut, and the output is laid out as ftyp + moov + mdat ("fast start"), so it
// plays while it is still loading.
//
// The input is read by byte ranges only: the moov box, then the kept samples. That
// is what makes this work on videos far larger than the function's memory, read
// straight from WhatsApp's CDN.

export interface RangeReader {
  size: number
  /** Bytes [start, end) of the file. */
  read(start: number, end: number): Promise<Buffer>
}

export interface CutPlan {
  /** ftyp + moov + mdat header, written before the sample data. */
  header: Buffer
  /** Byte ranges of the input to copy after the header, in this order. */
  runs: { start: number; end: number }[]
  /** Total output size. */
  size: number
  /** Seconds kept. */
  duration: number
  /** Seconds in the input. */
  originalDuration: number
}

// Boxes that only group other boxes and are rebuilt from their children.
const CONTAINERS = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'edts'])
// Sample-indexed tables that would have to be cut too. All of them are optional
// hints, so they are dropped rather than rewritten.
const DROPPED = new Set(['sdtp', 'sbgp', 'sgpd', 'subs', 'stps', 'cslg', 'saiz', 'saio', 'padb', 'stdp'])
const MAX_MOOV_BYTES = 64 * 1024 * 1024

interface Node {
  type: string
  /** The whole box, for boxes kept as they are. */
  raw?: Buffer
  children?: Node[]
}

interface BoxHeader {
  type: string
  size: number
  headerSize: number
}

function readHeader(buf: Buffer, pos: number, available: number): BoxHeader | null {
  if (available < 8) return null
  let size = buf.readUInt32BE(pos)
  const type = buf.toString('latin1', pos + 4, pos + 8)
  let headerSize = 8
  if (size === 1) {
    if (available < 16) return null
    size = Number(buf.readBigUInt64BE(pos + 8))
    headerSize = 16
  } else if (size === 0) {
    size = available
  }
  if (size < headerSize || size > available) return null
  return { type, size, headerSize }
}

function parseNodes(buf: Buffer, start: number, end: number): Node[] | null {
  const nodes: Node[] = []
  for (let pos = start; pos < end; ) {
    const header = readHeader(buf, pos, end - pos)
    if (!header) return null
    if (CONTAINERS.has(header.type)) {
      const children = parseNodes(buf, pos + header.headerSize, pos + header.size)
      if (!children) return null
      nodes.push({ type: header.type, children })
    } else {
      nodes.push({ type: header.type, raw: buf.subarray(pos, pos + header.size) })
    }
    pos += header.size
  }
  return nodes
}

function serialize(node: Node): Buffer {
  if (node.raw) return node.raw
  const body = Buffer.concat(node.children!.map(serialize))
  const header = Buffer.alloc(8)
  header.writeUInt32BE(body.length + 8)
  header.write(node.type, 4, 'latin1')
  return Buffer.concat([header, body])
}

const child = (node: Node, type: string) => node.children?.find((c) => c.type === type)

/** Offset of a leaf box's payload (after size, type and, for 64-bit sizes, largesize). */
const bodyOf = (raw: Buffer) => (raw.readUInt32BE(0) === 1 ? 16 : 8)

function fullBox(type: string, version: number, body: Buffer): Buffer {
  const header = Buffer.alloc(12)
  header.writeUInt32BE(body.length + 12)
  header.write(type, 4, 'latin1')
  header.writeUInt8(version, 8)
  return Buffer.concat([header, body])
}

function u32s(values: ArrayLike<number>): Buffer {
  const buf = Buffer.alloc(values.length * 4)
  for (let i = 0; i < values.length; i++) buf.writeUInt32BE(values[i], i * 4)
  return buf
}

/** Reads a duration field of mvhd, tkhd or mdhd; version 1 boxes use 64-bit fields. */
function readTimeField(raw: Buffer, v0: number, v1: number): number {
  const b = bodyOf(raw)
  return raw.readUInt8(b) === 1 ? Number(raw.readBigUInt64BE(b + v1)) : raw.readUInt32BE(b + v0)
}

function writeTimeField(raw: Buffer, v0: number, v1: number, value: number): Buffer {
  const copy = Buffer.from(raw)
  const b = bodyOf(copy)
  if (copy.readUInt8(b) === 1) copy.writeBigUInt64BE(BigInt(Math.round(value)), b + v1)
  else copy.writeUInt32BE(Math.min(0xffffffff, Math.round(value)), b + v0)
  return copy
}

// Field offsets from the start of the payload (version/flags included).
const MVHD_TIMESCALE = [12, 20] as const
const MVHD_DURATION = [16, 24] as const
const TKHD_DURATION = [20, 28] as const
const MDHD_TIMESCALE = [12, 20] as const
const MDHD_DURATION = [16, 24] as const

interface Track {
  trak: Node
  stbl: Node
  handler: string
  timescale: number
  count: number
  sizes: Uint32Array
  offsets: Float64Array
  dts: Float64Array
  deltas: Uint32Array
  /** Composition offsets, if the track has a ctts box. */
  cts: Int32Array | null
  cttsVersion: number
  /** Sync flags, or null if every sample is a sync sample (no stss box). */
  sync: Uint8Array | null
  descriptions: Uint32Array
  /** Constant sample size from stsz, or 0. */
  constantSize: number
  /** Cumulative byte sizes: prefix[i] is the size of samples 0..i-1. */
  prefix: Float64Array
}

function parseTrack(trak: Node): Track | null {
  const mdia = child(trak, 'mdia')
  const stbl = mdia && child(child(mdia, 'minf') ?? { type: '' }, 'stbl')
  const mdhd = mdia && child(mdia, 'mdhd')?.raw
  const hdlr = mdia && child(mdia, 'hdlr')?.raw
  if (!stbl || !mdhd || !hdlr) return null
  const table = (type: string) => {
    const raw = child(stbl, type)?.raw
    return raw ? raw.subarray(bodyOf(raw)) : undefined
  }
  if (child(stbl, 'stz2')) return null
  const stsz = table('stsz')
  const stts = table('stts')
  const stsc = table('stsc')
  const stco = table('stco')
  const co64 = table('co64')
  if (!stsz || !stts || !stsc || (!stco && !co64)) return null

  const constantSize = stsz.readUInt32BE(4)
  const count = stsz.readUInt32BE(8)
  const sizes = new Uint32Array(count)
  for (let i = 0; i < count; i++) sizes[i] = constantSize || stsz.readUInt32BE(12 + i * 4)

  const deltas = new Uint32Array(count)
  const dts = new Float64Array(count)
  let sample = 0
  let time = 0
  for (let e = 0, n = stts.readUInt32BE(4); e < n; e++) {
    const runLength = stts.readUInt32BE(8 + e * 8)
    const delta = stts.readUInt32BE(12 + e * 8)
    for (let k = 0; k < runLength && sample < count; k++, sample++) {
      dts[sample] = time
      deltas[sample] = delta
      time += delta
    }
  }
  if (sample < count) return null

  let cts: Int32Array | null = null
  let cttsVersion = 0
  const ctts = table('ctts')
  if (ctts) {
    cttsVersion = ctts.readUInt8(0)
    cts = new Int32Array(count)
    sample = 0
    for (let e = 0, n = ctts.readUInt32BE(4); e < n; e++) {
      const runLength = ctts.readUInt32BE(8 + e * 8)
      const offset = cttsVersion === 1 ? ctts.readInt32BE(12 + e * 8) : ctts.readUInt32BE(12 + e * 8)
      for (let k = 0; k < runLength && sample < count; k++, sample++) cts[sample] = offset
    }
  }

  let sync: Uint8Array | null = null
  const stss = table('stss')
  if (stss) {
    sync = new Uint8Array(count)
    for (let e = 0, n = stss.readUInt32BE(4); e < n; e++) {
      const number = stss.readUInt32BE(8 + e * 4)
      if (number >= 1 && number <= count) sync[number - 1] = 1
    }
  }

  const chunkCount = (stco ?? co64)!.readUInt32BE(4)
  const chunkOffset = (c: number) => (stco ? stco.readUInt32BE(8 + c * 4) : Number(co64!.readBigUInt64BE(8 + c * 8)))
  const offsets = new Float64Array(count)
  const descriptions = new Uint32Array(count)
  sample = 0
  const entries = stsc.readUInt32BE(4)
  for (let e = 0; e < entries; e++) {
    const first = stsc.readUInt32BE(8 + e * 12) - 1
    const perChunk = stsc.readUInt32BE(12 + e * 12)
    const description = stsc.readUInt32BE(16 + e * 12)
    const last = e + 1 < entries ? stsc.readUInt32BE(8 + (e + 1) * 12) - 1 : chunkCount
    for (let c = first; c < last && sample < count; c++) {
      let offset = chunkOffset(c)
      for (let k = 0; k < perChunk && sample < count; k++, sample++) {
        offsets[sample] = offset
        descriptions[sample] = description
        offset += sizes[sample]
      }
    }
  }
  if (sample < count) return null

  const prefix = new Float64Array(count + 1)
  for (let i = 0; i < count; i++) prefix[i + 1] = prefix[i] + sizes[i]

  return {
    trak,
    stbl,
    handler: hdlr.toString('latin1', bodyOf(hdlr) + 8, bodyOf(hdlr) + 12),
    timescale: readTimeField(mdhd, MDHD_TIMESCALE[0], MDHD_TIMESCALE[1]) || 1,
    count,
    sizes,
    offsets,
    dts,
    deltas,
    cts,
    cttsVersion,
    sync,
    descriptions,
    constantSize,
    prefix,
  }
}

/** Number of samples of `track` that start before `seconds`. */
function keptCount(track: Track, seconds: number): number {
  const limit = seconds * track.timescale
  let lo = 0
  let hi = track.count
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (track.dts[mid] < limit) lo = mid + 1
    else hi = mid
  }
  return lo
}

function runLengths(values: ArrayLike<number>, count: number): [number, number][] {
  const runs: [number, number][] = []
  for (let i = 0; i < count; i++) {
    const last = runs[runs.length - 1]
    if (last && last[1] === values[i]) last[0]++
    else runs.push([1, values[i]])
  }
  return runs
}

interface Layout {
  /** Per track: chunk offsets relative to the start of the sample data. */
  chunkOffsets: number[][]
  /** Per track: stsc entries [first chunk, samples per chunk, description]. */
  stsc: [number, number, number][][]
  runs: { start: number; end: number }[]
  dataSize: number
}

/**
 * Lays out the kept samples in their original file order. Consecutive samples of
 * one track form a chunk, and contiguous input bytes form one run to copy.
 */
function layout(tracks: Track[], kept: number[]): Layout | null {
  const order: { track: number; index: number; offset: number }[] = []
  tracks.forEach((track, t) => {
    for (let i = 0; i < kept[t]; i++) {
      // Chunks must follow the sample order, so offsets have to rise within a track.
      if (i > 0 && track.offsets[i] < track.offsets[i - 1] + track.sizes[i - 1]) return
      order.push({ track: t, index: i, offset: track.offsets[i] })
    }
  })
  if (order.length !== kept.reduce((a, b) => a + b, 0)) return null
  order.sort((a, b) => a.offset - b.offset)

  const chunkOffsets: number[][] = tracks.map(() => [])
  const perChunk: { count: number; description: number }[][] = tracks.map(() => [])
  const runs: { start: number; end: number }[] = []
  let position = 0
  let previous = null as { track: number; index: number } | null
  for (const { track: t, index, offset } of order) {
    const size = tracks[t].sizes[index]
    const description = tracks[t].descriptions[index]
    const chunks = perChunk[t]
    if (previous?.track === t && previous.index === index - 1 && chunks[chunks.length - 1].description === description) {
      chunks[chunks.length - 1].count++
    } else {
      chunkOffsets[t].push(position)
      chunks.push({ count: 1, description })
    }
    const run = runs[runs.length - 1]
    if (run && run.end === offset) run.end += size
    else runs.push({ start: offset, end: offset + size })
    position += size
    previous = { track: t, index }
  }

  const stsc = perChunk.map((chunks) => {
    const entries: [number, number, number][] = []
    chunks.forEach(({ count, description }, c) => {
      const last = entries[entries.length - 1]
      if (!last || last[1] !== count || last[2] !== description) entries.push([c + 1, count, description])
    })
    return entries
  })
  return { chunkOffsets, stsc, runs, dataSize: position }
}

function rebuildStbl(track: Track, count: number, chunkOffsets: number[], stsc: [number, number, number][], base: number): Node {
  const stts = runLengths(track.deltas, count)
  const boxes: Node[] = []
  for (const node of track.stbl.children!) {
    if (DROPPED.has(node.type)) continue
    switch (node.type) {
      case 'stts':
        boxes.push({ type: 'stts', raw: fullBox('stts', 0, u32s([stts.length, ...stts.flat()])) })
        break
      case 'ctts': {
        const runs = runLengths(track.cts!, count)
        const body = Buffer.alloc(4 + runs.length * 8)
        body.writeUInt32BE(runs.length)
        runs.forEach(([n, offset], i) => {
          body.writeUInt32BE(n, 4 + i * 8)
          if (track.cttsVersion === 1) body.writeInt32BE(offset, 8 + i * 8)
          else body.writeUInt32BE(offset >>> 0, 8 + i * 8)
        })
        boxes.push({ type: 'ctts', raw: fullBox('ctts', track.cttsVersion, body) })
        break
      }
      case 'stss': {
        const numbers: number[] = []
        for (let i = 0; i < count; i++) if (track.sync![i]) numbers.push(i + 1)
        boxes.push({ type: 'stss', raw: fullBox('stss', 0, u32s([numbers.length, ...numbers])) })
        break
      }
      case 'stsz': {
        const sizes = track.constantSize ? [] : Array.from(track.sizes.subarray(0, count))
        boxes.push({ type: 'stsz', raw: fullBox('stsz', 0, u32s([track.constantSize, count, ...sizes])) })
        break
      }
      case 'stsc':
        boxes.push({ type: 'stsc', raw: fullBox('stsc', 0, u32s([stsc.length, ...stsc.flat()])) })
        break
      case 'stco':
      case 'co64':
        // Output files stay below 4 GB, so 32-bit offsets always do.
        boxes.push({ type: 'stco', raw: fullBox('stco', 0, u32s([chunkOffsets.length, ...chunkOffsets.map((o) => o + base)])) })
        break
      default:
        boxes.push(node)
    }
  }
  return { type: 'stbl', children: boxes }
}

/** Shortens the edit list to `duration` (movie timescale), dropping edits past it. */
function rebuildElst(raw: Buffer, duration: number): Buffer {
  const b = bodyOf(raw)
  const version = raw.readUInt8(b)
  const count = raw.readUInt32BE(b + 4)
  const entrySize = version === 1 ? 20 : 12
  const entries: Buffer[] = []
  let remaining = duration
  for (let e = 0; e < count && remaining > 0; e++) {
    const entry = Buffer.from(raw.subarray(b + 8 + e * entrySize, b + 8 + (e + 1) * entrySize))
    const segment = version === 1 ? Number(entry.readBigUInt64BE(0)) : entry.readUInt32BE(0)
    const kept = Math.min(segment, remaining)
    if (version === 1) entry.writeBigUInt64BE(BigInt(Math.round(kept)), 0)
    else entry.writeUInt32BE(Math.round(kept), 0)
    entries.push(entry)
    remaining -= kept
  }
  const countField = Buffer.alloc(4)
  countField.writeUInt32BE(entries.length)
  return fullBox('elst', version, Buffer.concat([countField, ...entries]))
}

function rebuildMoov(moov: Node, tracks: Track[], kept: number[], plan: Layout, base: number): Buffer {
  const mvhd = child(moov, 'mvhd')!.raw!
  const movieTimescale = readTimeField(mvhd, MVHD_TIMESCALE[0], MVHD_TIMESCALE[1]) || 1
  let movieDuration = 0
  const traks = new Map<Node, Node>()
  tracks.forEach((track, t) => {
    const count = kept[t]
    const mediaDuration = count ? track.dts[count - 1] + track.deltas[count - 1] : 0
    const tkhd = child(track.trak, 'tkhd')!.raw!
    const presentation = Math.min(
      readTimeField(tkhd, TKHD_DURATION[0], TKHD_DURATION[1]),
      (mediaDuration / track.timescale) * movieTimescale,
    )
    movieDuration = Math.max(movieDuration, presentation)
    const mdia = child(track.trak, 'mdia')!
    const minf = child(mdia, 'minf')!
    const stbl = rebuildStbl(track, count, plan.chunkOffsets[t], plan.stsc[t], base)
    traks.set(track.trak, {
      type: 'trak',
      children: track.trak.children!.map((node) => {
        if (node.type === 'tkhd') return { type: 'tkhd', raw: writeTimeField(tkhd, TKHD_DURATION[0], TKHD_DURATION[1], presentation) }
        if (node.type === 'edts') {
          return {
            type: 'edts',
            children: node.children!.map((e) => (e.type === 'elst' ? { type: 'elst', raw: rebuildElst(e.raw!, presentation) } : e)),
          }
        }
        if (node.type !== 'mdia') return node
        return {
          type: 'mdia',
          children: mdia.children!.map((m) => {
            if (m.type === 'mdhd') return { type: 'mdhd', raw: writeTimeField(m.raw!, MDHD_DURATION[0], MDHD_DURATION[1], mediaDuration) }
            if (m.type !== 'minf') return m
            return { type: 'minf', children: minf.children!.map((n) => (n.type === 'stbl' ? stbl : n)) }
          }),
        }
      }),
    })
  })
  return serialize({
    type: 'moov',
    children: moov.children!.map((node) => {
      if (node.type === 'mvhd') return { type: 'mvhd', raw: writeTimeField(mvhd, MVHD_DURATION[0], MVHD_DURATION[1], movieDuration) }
      return traks.get(node) ?? node
    }),
  })
}

function mdatHeader(dataSize: number): Buffer {
  const header = Buffer.alloc(8)
  header.writeUInt32BE(dataSize + 8)
  header.write('mdat', 4, 'latin1')
  return header
}

/**
 * Plans a cut of the file so the output is at most `limit` bytes, keeping as much as
 * possible from the start. Returns null if the file can't be cut: not an MP4 or
 * QuickTime file, fragmented, no video track, or not even the first keyframe fits.
 */
export async function planCut(reader: RangeReader, limit: number): Promise<CutPlan | null> {
  // Walk the top-level boxes by their headers alone; mdat is never read here.
  const top: { type: string; start: number; size: number }[] = []
  for (let pos = 0; pos < reader.size; ) {
    const buf = await reader.read(pos, Math.min(pos + 16, reader.size))
    const header = readHeader(buf, 0, reader.size - pos)
    if (!header) return null
    top.push({ type: header.type, start: pos, size: header.size })
    pos += header.size
  }
  const moovBox = top.find((b) => b.type === 'moov')
  if (!moovBox || moovBox.size > MAX_MOOV_BYTES || top.some((b) => b.type === 'moof')) return null
  const ftypBox = top.find((b) => b.type === 'ftyp')
  const ftyp = ftypBox ? await reader.read(ftypBox.start, ftypBox.start + ftypBox.size) : Buffer.alloc(0)

  const moovBytes = await reader.read(moovBox.start, moovBox.start + moovBox.size)
  const moov = parseNodes(moovBytes, 0, moovBytes.length)?.[0]
  if (!moov?.children || !child(moov, 'mvhd') || child(moov, 'mvex')) return null
  const tracks: Track[] = []
  for (const trak of moov.children.filter((n) => n.type === 'trak')) {
    const track = parseTrack(trak)
    if (!track) return null
    tracks.push(track)
  }
  const video = tracks.find((t) => t.handler === 'vide')
  if (!video) return null

  const duration = (track: Track) => (track.count ? (track.dts[track.count - 1] + track.deltas[track.count - 1]) / track.timescale : 0)
  const originalDuration = Math.max(...tracks.map(duration))
  // Candidate cut points: every keyframe after the first.
  const cuts: number[] = []
  for (let i = 1; i < video.count; i++) if (!video.sync || video.sync[i]) cuts.push(video.dts[i] / video.timescale)

  const sizeAt = (seconds: number) => tracks.reduce((sum, t) => sum + t.prefix[keptCount(t, seconds)], 0)
  // The new moov is about as large as the old one (fewer samples, but possibly more
  // chunks), so plan with that and correct below if it came out larger.
  const overhead = ftyp.length + moovBytes.length + 16
  let lo = 0
  let hi = cuts.length - 1
  let best = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (sizeAt(cuts[mid]) + overhead <= limit) {
      best = mid
      lo = mid + 1
    } else hi = mid - 1
  }

  for (; best >= 0; best--) {
    const seconds = cuts[best]
    const kept = tracks.map((t) => keptCount(t, seconds))
    const plan = layout(tracks, kept)
    if (!plan) return null
    // Offsets don't change the moov's size, so one pass finds where the data starts.
    const draft = rebuildMoov(moov, tracks, kept, plan, 0)
    const base = ftyp.length + draft.length + 8
    const size = base + plan.dataSize
    if (size > limit) continue
    const header = Buffer.concat([ftyp, rebuildMoov(moov, tracks, kept, plan, base), mdatHeader(plan.dataSize)])
    return { header, runs: plan.runs, size, duration: seconds, originalDuration }
  }
  return null
}

/** Streams the planned output: header first, then the kept sample data in `piece`-sized reads. */
export async function* cutBytes(plan: CutPlan, reader: RangeReader, piece = 16 * 1024 * 1024): AsyncGenerator<Buffer> {
  yield plan.header
  for (const { start, end } of plan.runs) {
    for (let pos = start; pos < end; pos += piece) yield await reader.read(pos, Math.min(end, pos + piece))
  }
}
