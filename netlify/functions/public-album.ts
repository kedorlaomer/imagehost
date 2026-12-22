import type { Config, Context } from '@netlify/functions'
import type { PublicAlbum } from '../../shared/labels'
import { error, json } from '../lib/http'
import { liveItems, mediaLiveness, resolvePublication, toAlbumItem } from '../lib/labels'

// The data behind an album page. The page itself is the single-page app at /albums/:id.
export default async (req: Request, context: Context) => {
  const found = await resolvePublication(context.params.id, new URL(req.url).searchParams.get('token'), 'album')
  if (!found) return error(404, 'Not found')
  const { ownerId, label, publication } = found
  const album: PublicAlbum = {
    title: publication.title,
    description: label.description,
    items: liveItems(label, ownerId, await mediaLiveness([{ ownerId, label }])).map(toAlbumItem),
  }
  return json(album)
}

export const config: Config = {
  path: '/api/public/:id/album',
  method: 'GET',
}
