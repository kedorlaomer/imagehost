import { useEffect, useState } from 'react'
import { publicMediaPath, type PublicAlbum, type PublicAlbumItem } from '../shared/labels'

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

  // Arrow keys page through the album, Escape closes the item.
  useEffect(() => {
    if (open === null || !album) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(null)
      if (e.key === 'ArrowRight') setOpen((i) => (i === null ? i : Math.min(i + 1, album.items.length - 1)))
      if (e.key === 'ArrowLeft') setOpen((i) => (i === null ? i : Math.max(i - 1, 0)))
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, album])

  const src = (item: PublicAlbumItem, part: 'content' | 'thumbnail') => publicMediaPath(id, item.id, part, token)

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
        <div className="lightbox" role="dialog" aria-label={current.name} onClick={() => setOpen(null)}>
          <figure onClick={(e) => e.stopPropagation()}>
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
          </figure>
          {open > 0 && (
            <button className="nav prev" aria-label="Previous" onClick={(e) => (e.stopPropagation(), setOpen(open - 1))}>
              ‹
            </button>
          )}
          {open < album.items.length - 1 && (
            <button className="nav next" aria-label="Next" onClick={(e) => (e.stopPropagation(), setOpen(open + 1))}>
              ›
            </button>
          )}
          <button className="close" aria-label="Close" onClick={() => setOpen(null)}>
            ×
          </button>
        </div>
      )}
    </main>
  )
}
