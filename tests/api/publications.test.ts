import { beforeEach, describe, expect, it, vi } from 'vitest'
import { publicationStore } from '../../netlify/lib/labels'
import { ALBUM_UNAVAILABLE, FEED_ITEMS, MAX_PUBLICATION_TITLE, publicationPath, publicMediaPath, type Label, type Publication } from '../../shared/labels'
import { createLabel, labelsOf, publish, readBytes, someBytes, THUMBNAIL, upload } from '../support/media'
import { alice, call, nobody, ORIGIN } from '../support/site'

const get = (path: string, headers: Record<string, string> = {}) => call(nobody, 'GET', path, { origin: null, headers })
const albumData = (album: Publication, token = album.token) => get(`/api/public/${album.id}/album${token ? `?token=${token}` : ''}`)

let photo: string
let film: string
let label: Label
const bytes = someBytes(300)

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-07-01T12:00:00Z') })
  photo = (await upload(alice, { name: 'Tom & "Jerry" <1>.jpg', bytes })).id
  film = (await upload(alice, { name: 'film.mp4', type: 'video/mp4', thumbnail: false })).id
  label = await createLabel(alice, 'Holidays', [film, photo])
})

describe('publishing', () => {
  it('starts out public, on, and named after the label', async () => {
    const feed = await publish(alice, label.id, 'feed')
    expect(feed).toMatchObject({ title: 'Holidays', access: 'public', enabled: true, id: expect.stringMatching(/^[0-9a-f]{32}$/) })
    expect(feed.token).toBeUndefined()
  })

  it('changes only what is asked for', async () => {
    const before = await publish(alice, label.id, 'album', { access: 'token', title: 'Summer' })
    expect(await publish(alice, label.id, 'album', {})).toEqual(before)
    expect(await publish(alice, label.id, 'album', { title: 'Autumn' })).toEqual({ ...before, title: 'Autumn' })
  })

  it('keeps URL and title when the label is renamed', async () => {
    const album = await publish(alice, label.id, 'album')
    const renamed: Label = await (await call(alice, 'PATCH', `/api/labels/${label.id}`, { json: { name: 'Winter' } })).json()
    expect(renamed.album).toEqual(album)
  })

  it.each([{ title: ' ' }, { title: 'x'.repeat(MAX_PUBLICATION_TITLE + 1) }, { access: 'secret' }, { enabled: 'yes' }])('refuses %j', async (json) => {
    expect((await call(alice, 'PUT', `/api/labels/${label.id}/publications/album`, { json })).status).toBe(400)
  })

  it('knows feeds and albums only', async () => {
    expect((await call(alice, 'PUT', `/api/labels/${label.id}/publications/podcast`, { json: {} })).status).toBe(404)
  })

  it('leaves no trace when the label does not exist', async () => {
    expect((await call(alice, 'PUT', `/api/labels/${'0'.repeat(16)}/publications/album`, { json: {} })).status).toBe(404)
    expect((await publicationStore().list()).blobs).toEqual([])
  })
})

describe('an album with a token', () => {
  let album: Publication
  beforeEach(async () => {
    album = await publish(alice, label.id, 'album', { access: 'token', title: 'Summer' })
  })
  const everything = (token?: string) => [
    publicationPath('album', { id: album.id, token }),
    `/api/public/${album.id}/album${token ? `?token=${token}` : ''}`,
    publicMediaPath(album.id, photo, 'content', token),
    publicMediaPath(album.id, photo, 'thumbnail', token),
  ]
  const statuses = async (token?: string) => Promise.all(everything(token).map(async (path) => (await get(path)).status))

  it('opens with the token and in no other way', async () => {
    expect(await statuses(album.token)).toEqual([200, 200, 200, 200])
    expect(await statuses()).toEqual([404, 404, 404, 404])
    expect(await statuses('0'.repeat(48))).toEqual([404, 404, 404, 404])
  })

  it('gives everyone who asks wrongly the same answer', async () => {
    const wrongToken = await get(`/api/public/${album.id}/album?token=x`)
    const noAlbum = await get(`/api/public/${'0'.repeat(32)}/album`)
    expect(await wrongToken.text()).toBe(await noAlbum.text())
  })

  it('lists the items, newest first, without saying whose they are', async () => {
    const res = await albumData(album)
    const text = await res.clone().text()
    expect(await res.json()).toMatchObject({ title: 'Summer', items: [{ id: film, kind: 'video' }, { id: photo, size: 300 }] })
    expect(text).not.toContain(alice.id)
    expect(text).not.toContain(alice.email)
  })

  it('takes back every link when the token is rotated', async () => {
    const res = await call(alice, 'POST', `/api/labels/${label.id}/publications/album/rotate-token`)
    const rotated = ((await res.json()) as Label).album!
    expect(rotated.id).toBe(album.id)
    expect(await statuses(album.token)).toEqual([404, 404, 404, 404])
    expect(await statuses(rotated.token)).toEqual([200, 200, 200, 200])
  })

  it('needs no token once public, and a fresh one after that', async () => {
    expect((await publish(alice, label.id, 'album', { access: 'public' })).token).toBeUndefined()
    expect(await statuses()).toEqual([200, 200, 200, 200])
    const again = await publish(alice, label.id, 'album', { access: 'token' })
    expect(again.token).toMatch(/^[0-9a-f]{48}$/)
    expect(again.token).not.toBe(album.token)
  })

  it('can be switched off and on again under the same URL', async () => {
    await publish(alice, label.id, 'album', { enabled: false })
    expect(await statuses(album.token)).toEqual([404, 404, 404, 404])
    expect(await publish(alice, label.id, 'album', { enabled: true })).toEqual(album)
    expect(await statuses(album.token)).toEqual([200, 200, 200, 200])
  })

  it('is gone for good when deleted, and comes back under another URL', async () => {
    const path = `/api/labels/${label.id}/publications/album`
    expect((await call(alice, 'DELETE', path)).status).toBe(204)
    expect((await call(alice, 'DELETE', path)).status).toBe(404)
    expect(await statuses(album.token)).toEqual([404, 404, 404, 404])
    expect((await publish(alice, label.id, 'album')).id).not.toBe(album.id)
  })

  it('goes away with its label', async () => {
    await call(alice, 'DELETE', `/api/labels/${label.id}`)
    expect(await statuses(album.token)).toEqual([404, 404, 404, 404])
    expect((await publicationStore().list()).blobs).toEqual([])
  })
})

describe('files of a publication', () => {
  let album: Publication
  beforeEach(async () => {
    album = await publish(alice, label.id, 'album')
  })

  it('are served in ranges, to be checked again after an hour', async () => {
    const res = await get(publicMediaPath(album.id, photo, 'content'), { range: 'bytes=10-19' })
    expect(res.status).toBe(206)
    expect(res.headers.get('cache-control')).toBe('private, max-age=3600')
    expect((await readBytes(res)).equals(bytes.subarray(10, 20))).toBe(true)
    expect((await readBytes(await get(publicMediaPath(album.id, photo, 'thumbnail')))).equals(THUMBNAIL)).toBe(true)
  })

  it('are only those on the label', async () => {
    const { id: other } = await upload(alice)
    expect((await get(publicMediaPath(album.id, other, 'content'))).status).toBe(404)
    await call(alice, 'POST', `/api/labels/${label.id}/items`, { json: { remove: [photo] } })
    expect((await get(publicMediaPath(album.id, photo, 'content'))).status).toBe(404)
  })

  it('are gone once the media is deleted', async () => {
    await call(alice, 'DELETE', `/api/media/${photo}`)
    expect((await get(publicMediaPath(album.id, photo, 'content'))).status).toBe(404)
    expect((await get(publicMediaPath(album.id, photo, 'thumbnail'))).status).toBe(404)
    expect((await (await albumData(album)).json()).items).toHaveLength(1)
  })

  it('are content or thumbnail and nothing else', async () => {
    expect((await get(`/api/public/${album.id}/media/${photo}/record`)).status).toBe(404)
  })
})

describe('the feed', () => {
  it('is RSS with every item, escaped', async () => {
    await call(alice, 'PATCH', `/api/labels/${label.id}`, { json: { description: 'Sun & <sea>' } })
    const feed = await publish(alice, label.id, 'feed', { title: 'A & B' })
    const res = await get(`/feeds/${feed.id}`)
    const xml = await res.text()
    expect(res.headers.get('content-type')).toBe('application/rss+xml; charset=utf-8')
    expect(res.headers.get('cache-control')).toBe('private, max-age=300')
    expect(xml).toContain('<title>A &amp; B</title>')
    expect(xml).toContain('<description>Sun &amp; &lt;sea&gt;</description>')
    expect(xml).toContain('<title>Tom &amp; &quot;Jerry&quot; &lt;1&gt;.jpg</title>')
    expect(xml).toContain(`<enclosure url="${ORIGIN}${publicMediaPath(feed.id, photo, 'content')}" length="300" type="image/jpeg"/>`)
    expect(xml).toContain('<pubDate>Wed, 01 Jul 2026 12:00:00 GMT</pubDate>')
    expect(xml.match(/<item>/g)).toHaveLength(2)
    // The film has no thumbnail, and a video can't stand in for one.
    expect(xml.match(/<media:thumbnail /g)).toHaveLength(1)
  })

  it('carries its token in every link', async () => {
    const feed = await publish(alice, label.id, 'feed', { access: 'token' })
    const xml = await (await get(publicationPath('feed', feed))).text()
    const links = [...xml.matchAll(/https:\/\/site\.test\/(?:feeds|api)[^"&<]*/g)].map(([link]) => link)
    expect(links.length).toBeGreaterThan(5)
    for (const link of links) expect(link).toContain(`?token=${feed.token}`)
  })

  it('has no token to rotate while public', async () => {
    await publish(alice, label.id, 'feed')
    expect((await call(alice, 'POST', `/api/labels/${label.id}/publications/feed/rotate-token`)).status).toBe(409)
    expect((await call(alice, 'POST', `/api/labels/${label.id}/publications/album/rotate-token`)).status).toBe(404)
  })

  it('lists the newest items only', async () => {
    const { updateLabel } = await import('../../netlify/lib/labels')
    const { putRecord, getRecord } = await import('../../netlify/lib/storage')
    const record = (await getRecord(alice.id, photo))!
    const ids = Array.from({ length: FEED_ITEMS + 5 }, (_, i) => `00my1cn1qp${i.toString(16).padStart(16, '0')}`)
    await Promise.all(ids.map((id) => putRecord(alice.id, { ...record, id })))
    await updateLabel(alice.id, label.id, (l) => ({ ...l, items: ids.map((mediaId) => ({ ...l.items[0], mediaId })) }))
    const feed = await publish(alice, label.id, 'feed')
    const xml = await (await get(`/feeds/${feed.id}`)).text()
    expect(xml.match(/<item>/g)).toHaveLength(FEED_ITEMS)
    expect(xml).toContain(ids[0])
    expect(xml).not.toContain(ids[FEED_ITEMS])
    const album = await publish(alice, label.id, 'album')
    expect((await (await albumData(album)).json()).items).toHaveLength(FEED_ITEMS + 5)
  })

  // Known bug: a control character is allowed in a file name but nowhere in XML, so one
  // such item makes the whole feed unreadable.
  it.fails('stays valid XML when a file name has a control character', async () => {
    const { id } = await upload(alice, { name: 'odd\u0001name.jpg' })
    await call(alice, 'POST', `/api/labels/${label.id}/items`, { json: { add: [id] } })
    const feed = await publish(alice, label.id, 'feed')
    expect(await (await get(`/feeds/${feed.id}`)).text()).not.toMatch(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/)
  })
})

describe('the album page', () => {
  it('can be read, and previewed in a chat, without running a script', async () => {
    const album = await publish(alice, label.id, 'album', { access: 'token', title: 'Summer <3' })
    const res = await get(publicationPath('album', album))
    const html = await res.text()
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(html).toContain('<h1>Summer &lt;3</h1>')
    expect(html).toContain('<span class="muted">2 items</span>')
    expect(html).toContain('Tom &amp; &quot;Jerry&quot; &lt;1&gt;.jpg')
    // The film is newer but has no picture to show.
    expect(html).toContain(`<meta property="og:image" content="${ORIGIN}${publicMediaPath(album.id, photo, 'thumbnail', album.token)}">`)
  })

  it('may be found by search engines only when it needs no token', async () => {
    const secret = await publish(alice, label.id, 'album', { access: 'token' })
    expect((await get(publicationPath('album', secret))).headers.get('x-robots-tag')).toBe('noindex, nofollow')
    const open = await publish(alice, label.id, 'album', { access: 'public' })
    expect((await get(publicationPath('album', open))).headers.has('x-robots-tag')).toBe(false)
  })

  it('says so when there is no album', async () => {
    const res = await get(`/albums/${'0'.repeat(32)}`)
    expect(res.status).toBe(404)
    expect(await res.text()).toContain(ALBUM_UNAVAILABLE)
  })
})

it('does not open a feed as an album or the other way round', async () => {
  const feed = await publish(alice, label.id, 'feed')
  const album = await publish(alice, label.id, 'album')
  expect((await get(`/api/public/${feed.id}/album`)).status).toBe(404)
  expect((await get(`/albums/${feed.id}`)).status).toBe(404)
  expect((await get(`/feeds/${album.id}`)).status).toBe(404)
  expect((await labelsOf(alice))[0]).toMatchObject({ feed: { id: feed.id }, album: { id: album.id } })
})
