import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import type { PublicAlbum } from '../shared/labels'
import { Album } from './Album'
import { App } from './App'
import './styles.css'

/**
 * The album a function wrote the page out from, if there is one. With it the album is not
 * fetched again: the lightbox is added to the page that is already showing the album.
 */
function seededAlbum(): PublicAlbum | undefined {
  const data = document.getElementById('album-data')
  try {
    return data ? (JSON.parse(data.textContent ?? '') as PublicAlbum) : undefined
  } catch {
    // Nothing to seed from: the album is fetched as usual.
    return undefined
  }
}

const album = /^\/albums\/([0-9a-f]{32})\/?$/.exec(location.pathname)
const token = new URLSearchParams(location.search).get('token') ?? undefined
// The album page is drawn into the album the function already wrote into the page; the
// app replaces it with the same album, which the lightbox is then added to. Everywhere
// else, and should the function's page not be there, the app owns the whole document.
const container = (album ? document.querySelector('main.album') : null) ?? document.getElementById('root')

createRoot(container!).render(
  <StrictMode>{album ? <Album id={album[1]} token={token} seeded={seededAlbum()} /> : <App />}</StrictMode>,
)
