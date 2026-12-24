import { describe, expect, it } from 'vitest'
import { formatAdded, publicationPath, publicMediaPath } from '../../shared/labels'
import { CHUNK_SIZE, chunkCountFor, formatBytes, kindOf, maxSizeLabel, ownerLabel } from '../../shared/media'
import { chooseCopy, compareCopies, isImportable, isRetryable, jidLabel, shownCopy, whatsAppItemUrl, type WhatsAppItem } from '../../shared/whatsapp'

const KB = 1024
const MB = 1024 * KB
const GB = 1024 * MB

describe('sizes', () => {
  it.each([
    [1, '1 KB'],
    [1536, '2 KB'],
    [MB, '1.0 MB'],
    [200 * MB, '200.0 MB'],
    [GB, '1.0 GB'],
    [1.25 * GB, '1.3 GB'],
  ])('shows %i bytes as %s', (bytes, text) => expect(formatBytes(bytes)).toBe(text))

  // Known bug: the unit is chosen before rounding.
  it.fails('never shows 1024 of a unit', () => {
    expect(formatBytes(MB - 1)).toBe('1.0 MB')
    expect(formatBytes(GB - 1)).toBe('1.0 GB')
  })

  it('names the limits', () => expect([maxSizeLabel('image'), maxSizeLabel('video')]).toEqual(['16 MB', '1 GB']))

  it.each([
    [1, 1],
    [CHUNK_SIZE, 1],
    [CHUNK_SIZE + 1, 2],
    [GB, 256],
  ])('splits %i bytes into %i chunk(s)', (size, chunks) => expect(chunkCountFor(size)).toBe(chunks))
})

it.each([
  ['image/avif', 'image'],
  ['video/quicktime', 'video'],
  ['image/svg+xml', null],
  ['text/html', null],
  ['', null],
])('takes %j for %s', (type, kind) => expect(kindOf(type)).toBe(kind))

it('names uploaders', () => {
  expect(ownerLabel({ id: 'anonymous', anonymous: true })).toBe('Anonymous')
  expect(ownerLabel({ id: '1', anonymous: false, email: 'a@b.c', name: 'A' })).toBe('a@b.c')
  expect(ownerLabel({ id: '1', anonymous: false, deleted: true })).toBe('1 (deleted user)')
})

it('builds public links, with the token where there is one', () => {
  expect(publicationPath('feed', { id: 'f' })).toBe('/feeds/f')
  expect(publicationPath('album', { id: 'a', token: 't&' })).toBe('/albums/a?token=t%26')
  expect(publicMediaPath('p', 'm', 'content', 't')).toBe('/api/public/p/media/m/content?token=t')
})

it('shows the day an item was added', () => expect(formatAdded('2026-07-01T12:00:00Z')).toBe('Jul 1, 2026'))

const copy = (change: Partial<WhatsAppItem>): WhatsAppItem => ({
  id: '1',
  chat: 'c',
  fromMe: false,
  isStatus: false,
  sentAt: '2026-04-10T00:00:00.000Z',
  kind: 'video',
  type: 'video/mp4',
  size: 10,
  state: 'ready',
  hasThumbnail: false,
  width: 100,
  height: 100,
  ...change,
})

describe('copies of the same media', () => {
  it.each<[string, Partial<WhatsAppItem>, Partial<WhatsAppItem>]>([
    ['a complete file before one that was cut', {}, { cut: { originalSize: 1, originalDuration: 1 }, width: 900 }],
    ['more pixels', { width: 200, codec: 'hevc' }, {}],
    ['H.264 before a newer codec', {}, { codec: 'hevc', size: 99 }],
    ['more bytes', { size: 11, alternateOf: '0' }, {}],
    ['the first message', {}, { alternateOf: '0' }],
  ])('prefer %s', (_, better, worse) => {
    expect(compareCopies(copy(better), copy(worse))).toBeLessThan(0)
    expect(compareCopies(copy(worse), copy(better))).toBeGreaterThan(0)
  })

  it('are decided between only once no better one can still arrive', () => {
    const good = (state: WhatsAppItem['state']) => copy({ id: 'good', width: 200, state })
    const poor = copy({ id: 'poor' })
    expect(chooseCopy([poor, good('ready')])?.id).toBe('good')
    expect(chooseCopy([poor, good('failed')])?.id).toBe('poor')
    expect(chooseCopy([poor, good('pending')])).toBeNull()
    expect(chooseCopy([poor, good('waiting')])).toBeNull()
    expect(shownCopy([poor, good('pending')]).id).toBe('poor')
    expect(shownCopy([{ ...poor, state: 'pending' }, good('pending')]).id).toBe('good')
  })
})

describe('WhatsApp items', () => {
  it('can be imported when the gallery can show them', () => {
    expect(isImportable(copy({}))).toBe(true)
    expect(isImportable(copy({ state: 'pending' }))).toBe(false)
    expect(isImportable(copy({ kind: 'audio', type: 'audio/ogg' }))).toBe(false)
    expect(isImportable(copy({ kind: 'image', type: 'image/png', size: 17 * MB }))).toBe(false)
  })

  it('can be asked for again unless that cannot help', () => {
    expect(isRetryable({ state: 'failed', reason: 'error' })).toBe(true)
    expect(isRetryable({ state: 'unavailable', reason: 'no-answer' })).toBe(true)
    expect(isRetryable({ state: 'unavailable', reason: 'view-once' })).toBe(false)
    expect(isRetryable({ state: 'failed', reason: 'no-key' })).toBe(false)
    expect(isRetryable({ state: 'ready' })).toBe(false)
  })

  it('have URLs that name their month', () => {
    expect(whatsAppItemUrl(copy({ id: 'x' }), 'content')).toBe('/api/whatsapp/media/x/content?m=2026-04')
  })
})

it.each([
  ['491@s.whatsapp.net', 'Mum'],
  ['492:7@s.whatsapp.net', '+492'],
  ['1-2@g.us', 'Group'],
  ['77@lid', '77'],
])('names %s %s', (jid, name) => expect(jidLabel(jid, { '491@s.whatsapp.net': 'Mum' })).toBe(name))
