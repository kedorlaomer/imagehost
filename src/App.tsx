import { logout } from '@netlify/identity'
import { Gallery } from './Gallery'
import { SetNewPassword, SignIn } from './SignIn'
import { useAuth } from './useAuth'

export function App() {
  const auth = useAuth()

  if (auth.status === 'loading') return <p className="muted center">Loading…</p>
  if (auth.status === 'signed-out') return <SignIn initialError={auth.error} />
  if (auth.status === 'recovery') return <SetNewPassword onDone={() => location.reload()} />

  const { user } = auth
  return (
    <>
      <header>
        <h1>Media</h1>
        <span className="user">
          {user.pictureUrl && <img src={user.pictureUrl} alt="" referrerPolicy="no-referrer" />}
          {user.name ?? user.email}
        </span>
        <button className="link" onClick={() => logout()}>Sign out</button>
      </header>
      <Gallery key={user.id} />
    </>
  )
}
