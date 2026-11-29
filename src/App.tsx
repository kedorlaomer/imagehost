import { logout } from '@netlify/identity'
import { useEffect, useState } from 'react'
import type { Me } from '../shared/media'
import { Gallery, type GalleryMode } from './Gallery'
import { SetNewPassword, SignIn } from './SignIn'
import { useAuth } from './useAuth'

/** Asks the server whether the signed-in user is an admin; that is the view that counts. */
function useIsAdmin(userId: string | undefined): boolean {
  const [isAdmin, setIsAdmin] = useState(false)
  useEffect(() => {
    setIsAdmin(false)
    if (!userId) return
    let cancelled = false
    fetch('/api/me', { credentials: 'same-origin' })
      .then((res) => (res.ok ? (res.json() as Promise<Me>) : null))
      .then((me) => !cancelled && setIsAdmin(!!me?.isAdmin))
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [userId])
  return isAdmin
}

export function App() {
  const auth = useAuth()
  const isAdmin = useIsAdmin(auth.status === 'signed-in' ? auth.user.id : undefined)
  const [mode, setMode] = useState<GalleryMode>('mine')

  if (auth.status === 'loading') return <p className="muted center">Loading…</p>
  if (auth.status === 'signed-out') return <SignIn initialError={auth.error} />
  if (auth.status === 'recovery') return <SetNewPassword onDone={() => location.reload()} />

  const { user } = auth
  const view = isAdmin ? mode : 'mine'
  return (
    <>
      <header>
        <h1>Media</h1>
        {isAdmin && (
          <nav className="tabs" aria-label="View">
            <button className={view === 'mine' ? 'active' : undefined} onClick={() => setMode('mine')}>
              My media
            </button>
            <button className={view === 'all' ? 'active' : undefined} onClick={() => setMode('all')}>
              All media
            </button>
          </nav>
        )}
        <span className="user">
          {user.pictureUrl && <img src={user.pictureUrl} alt="" referrerPolicy="no-referrer" />}
          {user.name ?? user.email}
          {isAdmin && <span className="role">admin</span>}
        </span>
        <button className="link" onClick={() => logout()}>Sign out</button>
      </header>
      <Gallery key={`${user.id}:${view}`} mode={view} />
    </>
  )
}
