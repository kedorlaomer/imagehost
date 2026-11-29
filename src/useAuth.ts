import { getUser, handleAuthCallback, onAuthChange, type User } from '@netlify/identity'
import { useEffect, useState } from 'react'

export type AuthState =
  | { status: 'loading' }
  | { status: 'signed-out'; notice?: string; error?: string }
  | { status: 'recovery'; user: User }
  | { status: 'signed-in'; user: User }

export function useAuth(): AuthState {
  const [state, setState] = useState<AuthState>({ status: 'loading' })

  useEffect(() => {
    let cancelled = false
    const unsubscribe = onAuthChange((event, user) => {
      if (cancelled) return
      if (event === 'recovery' && user) setState({ status: 'recovery', user })
      else if (user) setState({ status: 'signed-in', user })
      else setState({ status: 'signed-out' })
    })

    // Completes OAuth redirects, email confirmations and password recovery links,
    // which all arrive as tokens in the URL hash.
    handleAuthCallback()
      .then(async (result) => {
        if (cancelled) return
        if (result?.type === 'recovery' && result.user) return setState({ status: 'recovery', user: result.user })
        const user = result?.user ?? (await getUser())
        if (!cancelled) setState(user ? { status: 'signed-in', user } : { status: 'signed-out' })
      })
      .catch((e: Error) => {
        if (!cancelled) setState({ status: 'signed-out', error: e.message })
      })

    return () => {
      cancelled = true
      unsubscribe()
    }
  }, [])

  return state
}
