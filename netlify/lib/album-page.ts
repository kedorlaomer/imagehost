import { formatBytes } from '../../shared/media'
import { formatAdded, publicMediaPath, type PublicAlbum, type PublicAlbumItem } from '../../shared/labels'

/**
 * The album page, written out by hand.
 *
 * It is a complete page on its own: a person with no JavaScript, and a chat app or a
 * crawler that fetches the link and never runs a script, both read the title, the
 * description and every item from it, and a tile opens its file in a new window. The app
 * that adds the lightbox is loaded at the end and is drawn into the album that is already
 * there, so it picks up where this page left off instead of fetching and drawing the album
 * a second time.
 */

/** What the page loads to make the album interactive; the names are fixed by the build. */
export interface AlbumAssets {
  script: string
  css: string
}

export interface AlbumPage {
  album: PublicAlbum
  /** The album's publication id, which every file of the album carries. */
  publicationId: string
  /** The access token, when the album needs one; it goes into every file URL. */
  token?: string
  /** The origin the page is served from, so a preview image can be an absolute URL. */
  origin: string
  assets: AlbumAssets
}

const escapeHtml = (text: string) =>
  text.replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&#39;' })[c]!)

/**
 * The album as the app reads it back out of the page, so that it does not have to ask for
 * it again. A `<` is escaped because it would otherwise be able to end the script element.
 */
const embed = (album: PublicAlbum) => JSON.stringify(album).replace(/</g, '\\u003c')

const head = (css: string, title: string, summary: string, preview: string | null) =>
  `<!doctype html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${escapeHtml(title)}</title>
<meta name="description" content="${escapeHtml(summary)}">
<meta property="og:type" content="website">
<meta property="og:title" content="${escapeHtml(title)}">
<meta property="og:description" content="${escapeHtml(summary)}">
${preview ? `<meta property="og:image" content="${escapeHtml(preview)}">\n` : ''}<meta name="twitter:card" content="summary_large_image">
<link rel="stylesheet" href="${css}">
</head>`

/** The item count, the way the album header shows it. */
const itemCount = (count: number) => (count === 1 ? '1 item' : `${count} items`)

/**
 * What a chat preview shows: the newest item that has a picture. A thumbnail is the small
 * one, except for an image without one, which stands in for itself — as it does on the page.
 * The URL is absolute, since a preview is fetched from wherever the link was posted.
 */
function coverOf(items: PublicAlbumItem[], publicationId: string, token: string | undefined, origin: string): string | null {
  for (const item of items) {
    const part = item.hasThumbnail ? 'thumbnail' : item.kind === 'image' ? 'content' : null
    if (!part) continue
    return new URL(publicMediaPath(publicationId, item.id, part, token), origin).href
  }
  return null
}

function tile(item: PublicAlbumItem, publicationId: string, token?: string): string {
  const file = publicMediaPath(publicationId, item.id, 'content', token)
  const preview = item.hasThumbnail
    ? publicMediaPath(publicationId, item.id, 'thumbnail', token)
    : item.kind === 'image'
      ? file
      : null
  const picture = preview
    ? `<img src="${escapeHtml(preview)}" alt="${escapeHtml(item.name)}" loading="lazy">`
    : '<span class="placeholder">▶</span>'
  const badge = item.kind === 'video' ? '<span class="badge">▶</span>' : ''
  const caption = `${formatAdded(item.addedAt)} · ${formatBytes(item.size)}`
  return `      <li>
        <figure>
          <a class="tile" href="${escapeHtml(file)}" target="_blank" rel="noopener noreferrer" title="${escapeHtml(item.name)}">
            ${picture}${badge}
          </a>
          <figcaption>
            <span class="name">${escapeHtml(item.name)}</span>
            <span class="muted">${escapeHtml(caption)}</span>
          </figcaption>
        </figure>
      </li>`
}

/**
 * The album, as it is written out without any JavaScript: header, description, every item.
 * What comes back is what the app is drawn into, so that the album a person without
 * JavaScript reads and the album the lightbox is added to are the same album.
 */
export function renderAlbumPage({ album, publicationId, token, origin, assets }: AlbumPage): string {
  const summary = album.description?.trim() || album.title
  const cover = coverOf(album.items, publicationId, token, origin)
  const tiles = album.items.map((item) => tile(item, publicationId, token)).join('\n')
  const grid = album.items.length
    ? `    <ul class="grid">\n${tiles}\n    </ul>`
    : '    <p class="empty muted">This album is empty.</p>'
  const description = album.description ? `    <p class="album-description">${escapeHtml(album.description)}</p>\n` : ''

  return `${head(assets.css, album.title, summary, cover)}
<body>
  <main class="album">
    <header>
      <h1>${escapeHtml(album.title)}</h1>
      <span class="muted">${itemCount(album.items.length)}</span>
    </header>
${description}${grid}
  </main>
<script type="application/json" id="album-data">${embed(album)}</script>
<script type="module" src="${assets.script}"></script>
</body>
</html>
`
}

/**
 * What an album URL that doesn't work answers with: the app says this in as many words,
 * and a page that only has to be read is not worth loading the app for.
 */
export function renderAlbumNotice(message: string, css: string): string {
  return `${head(css, 'Media', message, null)}
<body>
  <p class="center error">${escapeHtml(message)}</p>
</body>
</html>
`
}