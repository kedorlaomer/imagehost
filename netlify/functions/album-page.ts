import type { Config, Context } from '@netlify/functions'
import { ALBUM_UNAVAILABLE, type PublicAlbum } from '../../shared/labels'
import { renderAlbumNotice, renderAlbumPage } from '../lib/album-page'
import { liveItems, mediaLiveness, resolvePublication, toAlbumItem } from '../lib/labels'
import albumAssets from '../lib/album-assets'

/**
 * The album page itself, which the single-page app used to answer with an empty
 * `<div id="root">`. It is written out here so that a browser without JavaScript, and
 * the crawler or chat app behind a link preview, both get the title, the description and
 * the items in the page they asked for; the app then loads and makes it interactive.
 *
 * The page is only as fresh as its cache: switching an album off or rotating its token
 * takes effect at the latest a minute later, as it does for its feed.
 */
export default async (_req: Request, context: Context) => {
  const { id } = context.params
  const url = new URL(_req.url)
  const found = await resolvePublication(id, url.searchParams.get('token'), 'album')
  if (!found) return page(renderAlbumNotice(ALBUM_UNAVAILABLE, albumAssets.css), 404, 'public, max-age=60')

  const { ownerId, label, publication } = found
  const album: PublicAlbum = {
    title: publication.title,
    description: label.description,
    items: liveItems(label, ownerId, await mediaLiveness([{ ownerId, label }])).map(toAlbumItem),
  }

  // A token album's link is meant to be handed out and taken back, so a crawler is told
  // not to keep a copy of it.
  const robots = publication.access === 'token' ? 'noindex, nofollow' : null
  return page(
    renderAlbumPage({ album, publicationId: publication.id, token: publication.token, origin: url.origin, assets: albumAssets }),
    200,
    'private, max-age=60',
    robots,
  )
}

function page(body: string, status: number, cacheControl: string, robots?: string | null): Response {
  return new Response(body, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': cacheControl,
      ...(robots && { 'X-Robots-Tag': robots }),
    },
  })
}

export const config: Config = {
  path: '/albums/:id',
  method: 'GET',
}