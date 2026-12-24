import { getUser, refreshSession } from '@netlify/identity'

// Identity keeps the login in these two cookies. The access token in the first is good
// for an hour; the second holds what a new one is asked for with.
const ACCESS_COOKIE = 'nf_jwt'
const REFRESH_COOKIE = 'nf_refresh'

/** Identity won't renew this login any more; the user has to sign in again. */
export class LoginExpired extends Error {
  constructor() {
    super('Your login has expired. Sign in and choose the file again to continue')
  }
}

function cookie(name: string): string | null {
  const entry = document.cookie.split('; ').find((c) => c.startsWith(`${name}=`))
  return entry ? decodeURIComponent(entry.slice(name.length + 1)) : null
}

const setCookie = (name: string, value: string) => {
  document.cookie = `${name}=${encodeURIComponent(value)}; path=/; secure; samesite=lax`
}

/** The access token requests are being sent with. */
export const accessToken = () => cookie(ACCESS_COOKIE)

let renewal: Promise<void> | null = null

/**
 * Renews a login the server no longer accepted. `refused` is the access token it turned
 * down: when that has been replaced meanwhile there is nothing left to do, and requests
 * refused at the same time share one renewal. Throws `LoginExpired` if only signing in
 * again helps, and anything else if it is worth another try.
 */
export async function renewLogin(refused: string | null): Promise<void> {
  if (accessToken() !== refused) return
  renewal ??= renew().finally(() => {
    renewal = null
  })
  return renewal
}

async function renew(): Promise<void> {
  if (await refreshSession()) return

  // Identity renews a login by itself shortly before it expires, but forgets the session
  // if that fails, as it does while the network is down. The cookies outlive that.
  const refreshToken = cookie(REFRESH_COOKIE)
  if (!refreshToken) throw new LoginExpired()
  const res = await fetch('/.netlify/identity/token', {
    method: 'POST',
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken }),
  })
  if (!res.ok) {
    if (res.status < 500 && res.status !== 429) throw new LoginExpired()
    throw new Error(`Renewing the login failed (${res.status})`)
  }
  const token = (await res.json()) as { access_token: string; refresh_token: string }
  const save = () => {
    setCookie(ACCESS_COOKIE, token.access_token)
    setCookie(REFRESH_COOKIE, token.refresh_token)
  }
  save()
  // Picks the session up from the cookies again, but drops them if it can't.
  if (!(await getUser())) save()
}
