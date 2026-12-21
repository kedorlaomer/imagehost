import { useEffect, useState } from 'react'
import { publicMediaPath, type PublicAlbum, type PublicAlbumItem } from '../shared/labels'
import { Lightbox } from './Lightbox'
import { usePreloadNeighbours } from './preload'

/** A published label as a photo album. Needs no account; the URL is the key. */
export function Album({ id, token }: { id: string; token?: string }) {
  const [album, setAlbum] = useState<PublicAlbum | null>(null)
  const [error, setError] = useState<string>()
  const [open, setOpen] = useState<number | null>(null)

  useEffect(() => {
    const query = token ? `?token=${encodeURIComponent(token)}` : ''
    fetch(`/api/public/${encodeURIComponent(id)}/album${query}`)
      .then(async (res) => {
        if (res.status === 404) throw new Error('This album does not exist, is switched off, or the link is no longer valid.')
        if (!res.ok) throw new Error(`Could not load the album (${res.status})`)
        const data = (await res.json()) as PublicAlbum
        setAlbum(data)
        document.title = data.title
      })
      .catch((e: Error) => setError(e.message))
  }, [id, token])

  // The lightbox flips through the album with the arrow keys; swipes and ‹ › come with it.
  function step(delta: 1 | -1) {
    setOpen((i) => (i === null ? i : Math.min(Math.max(i + delta, 0), album!.items.length - 1)))
  }

  const src = (item: PublicAlbumItem, part: 'content' | 'thumbnail') => publicMediaPath(id, item.id, part, token)

  // The full-resolution ones on either side of the open item are asked for at once, so a swipe
  // lands on media that is already there rather than on a wait for it to arrive.
  usePreloadNeighbours(album?.items ?? [], open ?? -1, (item) => ({ url: src(item, 'content'), kind: item.kind }))

  if (error) return <p className="center error">{error}</p>
  if (!album) return <p className="muted center">Loading…</p>
  const current = open === null ? null : album.items[open]

  return (
    <main className="album">
      <header>
        <h1>{album.title}</h1>
        <span className="muted">{album.items.length === 1 ? '1 item' : `${album.items.length} items`}</span>
      </header>
      {album.description && <p className="album-description">{album.description}</p>}
      {album.items.length === 0 && <p className="empty muted">This album is empty.</p>}
      <ul className="grid">
        {album.items.map((item, i) => (
          <li key={item.id}>
            <button className="tile" onClick={() => setOpen(i)} title={item.name}>
              {item.hasThumbnail ? (
                <img src={src(item, 'thumbnail')} alt={item.name} loading="lazy" />
              ) : item.kind === 'image' ? (
                <img src={src(item, 'content')} alt={item.name} loading="lazy" />
              ) : (
                <span className="placeholder">▶</span>
              )}
              {item.kind === 'video' && <span className="badge">▶</span>}
            </button>
          </li>
        ))}
      </ul>

      {current && open !== null && (
        <Lightbox label={current.name} index={open} total={album.items.length} onStep={step} onClose={() => setOpen(null)}>
          {current.kind === 'image' ? (
            <img src={src(current, 'content')} alt={current.name} />
          ) : (
            <video key={current.id} src={src(current, 'content')} controls autoPlay playsInline />
          )}
          <figcaption>
            <span>{current.name}</span>
            <span className="muted">
              {open + 1} / {album.items.length}
            </span>
            <a href={src(current, 'content')} target="_blank" rel="noreferrer">
              Open original
            </a>
          </figcaption>
        </Lightbox>
      )}
    </main>
  )
}
