import { expect, it } from 'vitest'
import { renderAlbumNotice, renderAlbumPage } from '../../netlify/lib/album-page'
import type { PublicAlbumItem } from '../../shared/labels'

const EVIL = `</script><script>alert(1)</script>"'&`
const item = (change: Partial<PublicAlbumItem> = {}): PublicAlbumItem => ({
  id: 'i1',
  name: 'photo.jpg',
  kind: 'image',
  type: 'image/jpeg',
  size: 2048,
  hasThumbnail: true,
  addedAt: '2026-07-01T12:00:00Z',
  ...change,
})
const render = (album: { title?: string; description?: string; items?: PublicAlbumItem[] }, token?: string) =>
  renderAlbumPage({
    album: { title: 'Summer', items: [], ...album },
    publicationId: 'p1',
    token,
    origin: 'https://site.test',
    assets: { script: '/album.js', css: '/album.css' },
  })

it('lets no text of the album become markup or script', () => {
  const html = render({ title: EVIL, description: EVIL, items: [item({ name: EVIL })] })
  expect(html).not.toContain('<script>alert')
  expect(html.match(/<script/g)).toHaveLength(2)
  expect(html.match(/<\/script>/g)).toHaveLength(2)
})

it('hands the app the album exactly as it is', () => {
  const items = [item({ name: EVIL })]
  const data = /id="album-data">(.*?)<\/script>/s.exec(render({ title: EVIL, items }))![1]
  expect(JSON.parse(data)).toEqual({ title: EVIL, items })
})

it('previews the newest item that has a picture', () => {
  const cover = (...items: PublicAlbumItem[]) => /og:image" content="([^"]*)"/.exec(render({ items }, 't'))?.[1]
  const film = item({ id: 'film', kind: 'video', hasThumbnail: false })
  expect(cover(film, item())).toBe('https://site.test/api/public/p1/media/i1/thumbnail?token=t')
  expect(cover(item({ hasThumbnail: false }))).toBe('https://site.test/api/public/p1/media/i1/content?token=t')
  expect(cover(film)).toBeUndefined()
})

it('counts items, and says when there are none', () => {
  expect(render({ items: [item()] })).toContain('>1 item<')
  expect(render({ items: [item(), item()] })).toContain('>2 items<')
  expect(render({})).toContain('This album is empty.')
  expect(render({ items: [item()] })).toContain('Jul 1, 2026 · 2 KB')
})

it('escapes a notice', () => expect(renderAlbumNotice('<b>', '/x.css')).toContain('&lt;b&gt;'))
