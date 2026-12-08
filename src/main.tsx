import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { Album } from './Album'
import { App } from './App'
import './styles.css'

// Published albums are for anyone with the link, so they bypass sign-in entirely.
const album = /^\/albums\/([0-9a-f]{32})\/?$/.exec(location.pathname)
const token = new URLSearchParams(location.search).get('token') ?? undefined

createRoot(document.getElementById('root')!).render(
  <StrictMode>{album ? <Album id={album[1]} token={token} /> : <App />}</StrictMode>,
)
