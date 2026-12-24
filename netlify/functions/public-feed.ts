import type { Config, Context } from '@netlify/functions'
import { FEED_ITEMS, publicMediaPath, type PublicAlbumItem } from '../../shared/labels'
import { error } from '../lib/http'
import { liveItems, mediaLiveness, resolvePublication, toAlbumItem } from '../lib/labels'

// Characters XML can't contain, not even escaped; one of them makes the whole feed unreadable.
const NOT_XML = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g

const escapeXml = (text: string) =>
  text.replace(NOT_XML, '').replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' })[c]!)

/**
 * RSS 2.0, newest-labelled first. Each item carries the file as an enclosure, so
 * podcast-style readers can fetch it, and a thumbnail in the description for readers
 * that render HTML. Labelling an old photo makes it a new entry, which is the point.
 */
export default async (req: Request, context: Context) => {
  const token = new URL(req.url).searchParams.get('token')
  const found = await resolvePublication(context.params.id, token, 'feed')
  if (!found) return error(404, 'Not found')
  const { ownerId, label, publication } = found

  const origin = new URL(req.url).origin
  const media = (item: PublicAlbumItem, part: 'content' | 'thumbnail') =>
    origin + publicMediaPath(publication.id, item.id, part, publication.token)
  const items = liveItems(label, ownerId, await mediaLiveness([{ ownerId, label }])).slice(0, FEED_ITEMS).map(toAlbumItem)
  const self = new URL(req.url)
  self.search = token ? `?token=${encodeURIComponent(token)}` : ''

  const entries = items.map((item) => {
    const content = media(item, 'content')
    const preview = item.hasThumbnail ? media(item, 'thumbnail') : item.kind === 'image' ? content : null
    const html = `${preview ? `<p><a href="${escapeXml(content)}"><img src="${escapeXml(preview)}" alt="${escapeXml(item.name)}"/></a></p>` : ''}<p>${escapeXml(item.name)}</p>`
    return `    <item>
      <title>${escapeXml(item.name)}</title>
      <link>${escapeXml(content)}</link>
      <guid isPermaLink="false">${publication.id}:${item.id}</guid>
      <pubDate>${new Date(item.addedAt).toUTCString()}</pubDate>
      <description>${escapeXml(html)}</description>
      <enclosure url="${escapeXml(content)}" length="${item.size}" type="${escapeXml(item.type)}"/>
      <media:content url="${escapeXml(content)}" type="${escapeXml(item.type)}" medium="${item.kind}" fileSize="${item.size}"${item.width ? ` width="${item.width}"` : ''}${item.height ? ` height="${item.height}"` : ''}${item.duration ? ` duration="${Math.round(item.duration)}"` : ''}/>
${preview ? `      <media:thumbnail url="${escapeXml(preview)}"/>\n` : ''}    </item>`
  })

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:media="http://search.yahoo.com/mrss/">
  <channel>
    <title>${escapeXml(publication.title)}</title>
    <link>${escapeXml(origin)}</link>
    <description>${escapeXml(label.description ?? publication.title)}</description>
    <atom:link href="${escapeXml(self.href)}" rel="self" type="application/rss+xml"/>
${items[0] ? `    <lastBuildDate>${new Date(items[0].addedAt).toUTCString()}</lastBuildDate>\n` : ''}    <ttl>60</ttl>
${entries.join('\n')}
  </channel>
</rss>
`
  return new Response(xml, {
    headers: {
      'Content-Type': 'application/rss+xml; charset=utf-8',
      // Short enough that switching a feed off or rotating its token takes effect soon.
      'Cache-Control': 'private, max-age=300',
      'X-Content-Type-Options': 'nosniff',
    },
  })
}

export const config: Config = {
  path: '/feeds/:id',
  method: 'GET',
}
