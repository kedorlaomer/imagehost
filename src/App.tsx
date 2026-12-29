import { logout } from '@netlify/identity'
import { useEffect, useState } from 'react'
import type { Me } from '../shared/media'
import { apiFetch } from './api'
import { Gallery } from './Gallery'
import { AdminLabels, Labels } from './Labels'
import { EXPIRED_NOTICE } from './renewLogin'
import { SetNewPassword, SignIn } from './SignIn'
import { useAuth } from './useAuth'
import { useUploads } from './useUploads'
import { WhatsApp } from './WhatsApp'

/** Asks the server whether the signed-in user is an admin; that is the view that counts. */
function useIsAdmin(userId: string | undefined): boolean {
  const [isAdmin, setIsAdmin] = useState(false)
  useEffect(() => {
    setIsAdmin(false)
    if (!userId) return
    let cancelled = false
    apiFetch('/api/me')
      .then((res) => (res.ok ? (res.json() as Promise<Me>) : null))
      .then((me) => !cancelled && setIsAdmin(!!me?.isAdmin))
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [userId])
  return isAdmin
}

type View = 'mine' | 'labels' | 'whatsapp' | 'all' | 'all-labels'

const VIEWS: { view: View; title: string; adminOnly?: boolean }[] = [
  { view: 'mine', title: 'My media' },
  { view: 'labels', title: 'Labels' },
  { view: 'whatsapp', title: 'WhatsApp' },
  { view: 'all', title: 'All media', adminOnly: true },
  { view: 'all-labels', title: 'All labels', adminOnly: true },
]

export function App() {
  const auth = useAuth()
  const userId = auth.status === 'signed-in' ? auth.user.id : undefined
  const isAdmin = useIsAdmin(userId)
  const uploads = useUploads(userId)
  const [mode, setMode] = useState<View>('mine')

  if (auth.status === 'loading') return <p className="muted center">Loading…</p>
  if (auth.status === 'signed-out') return <SignIn initialError={auth.error} />
  // Nothing is left to show: the page that still looks signed in would only hold errors.
  if (auth.status === 'expired') return <SignIn initialError={EXPIRED_NOTICE} />
  if (auth.status === 'recovery') return <SetNewPassword onDone={() => location.reload()} />

  const { user } = auth
  const view = isAdmin || (mode !== 'all' && mode !== 'all-labels') ? mode : 'mine'
  return (
    <>
      <header>
        <h1>Media</h1>
        <nav className="tabs" aria-label="View">
          {VIEWS.filter((v) => isAdmin || !v.adminOnly).map((v) => (
            <button key={v.view} className={view === v.view ? 'active' : undefined} onClick={() => setMode(v.view)}>
              {v.title}
            </button>
          ))}
        </nav>
        <span className="user">
          {user.pictureUrl && <img src={user.pictureUrl} alt="" referrerPolicy="no-referrer" />}
          {user.name ?? user.email}
          {isAdmin && <span className="role">admin</span>}
        </span>
        <button className="link" onClick={() => logout()}>Sign out</button>
      </header>
      {(view === 'mine' || view === 'all') && <Gallery key={`${user.id}:${view}`} mode={view} uploads={uploads} />}
      {view === 'labels' && <Labels key={user.id} />}
      {view === 'whatsapp' && <WhatsApp key={user.id} />}
      {view === 'all-labels' && <AdminLabels key={user.id} />}
    </>
  )
}
