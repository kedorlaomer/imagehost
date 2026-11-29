import { AuthError, login, oauthLogin, requestPasswordRecovery, signup, updateUser } from '@netlify/identity'
import { useState, type FormEvent } from 'react'
import { AnonymousUpload } from './AnonymousUpload'

type Mode = 'login' | 'signup' | 'forgot'

const message = (e: unknown) => (e instanceof AuthError || e instanceof Error ? e.message : String(e))

export function SignIn({ initialError }: { initialError?: string }) {
  const [mode, setMode] = useState<Mode>('login')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(initialError)
  const [notice, setNotice] = useState<string>()

  async function submit(e: FormEvent) {
    e.preventDefault()
    setBusy(true)
    setError(undefined)
    setNotice(undefined)
    try {
      if (mode === 'login') {
        await login(email, password)
      } else if (mode === 'signup') {
        const user = await signup(email, password)
        if (!user.confirmedAt) setNotice(`We sent a confirmation link to ${email}. Open it to finish signing up.`)
      } else {
        await requestPasswordRecovery(email)
        setNotice(`If ${email} has an account, a reset link is on its way.`)
      }
    } catch (e) {
      setError(message(e))
    } finally {
      setBusy(false)
    }
  }

  const switchTo = (next: Mode) => () => {
    setMode(next)
    setError(undefined)
    setNotice(undefined)
  }

  return (
    <main className="auth">
      <h1>Media</h1>
      <p className="muted">Your private photo and video locker.</p>

      <button className="oauth google" type="button" onClick={() => oauthLogin('google')}>
        Continue with Google
      </button>

      <div className="divider">or</div>

      <form onSubmit={submit}>
        <label>
          Email
          <input type="email" autoComplete="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
        </label>
        {mode !== 'forgot' && (
          <label>
            Password
            <input
              type="password"
              autoComplete={mode === 'signup' ? 'new-password' : 'current-password'}
              required
              minLength={mode === 'signup' ? 8 : undefined}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </label>
        )}
        {error && <p className="error">{error}</p>}
        {notice && <p className="notice">{notice}</p>}
        <button type="submit" disabled={busy}>
          {mode === 'login' ? 'Sign in' : mode === 'signup' ? 'Create account' : 'Send reset link'}
        </button>
      </form>

      <p className="switch">
        {mode === 'login' ? (
          <>
            No account? <button className="link" onClick={switchTo('signup')}>Sign up</button>
            {' · '}
            <button className="link" onClick={switchTo('forgot')}>Forgot password?</button>
          </>
        ) : (
          <>
            Have an account? <button className="link" onClick={switchTo('login')}>Sign in</button>
          </>
        )}
      </p>

      <AnonymousUpload />
    </main>
  )
}

export function SetNewPassword({ onDone }: { onDone: () => void }) {
  const [password, setPassword] = useState('')
  const [error, setError] = useState<string>()
  const [busy, setBusy] = useState(false)

  async function submit(e: FormEvent) {
    e.preventDefault()
    setBusy(true)
    try {
      await updateUser({ password })
      onDone()
    } catch (e) {
      setError(message(e))
      setBusy(false)
    }
  }

  return (
    <main className="auth">
      <h1>Choose a new password</h1>
      <form onSubmit={submit}>
        <label>
          New password
          <input type="password" autoComplete="new-password" required minLength={8} value={password} onChange={(e) => setPassword(e.target.value)} />
        </label>
        {error && <p className="error">{error}</p>}
        <button type="submit" disabled={busy}>Save password</button>
      </form>
    </main>
  )
}
