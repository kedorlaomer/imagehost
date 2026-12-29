import { getUser, refreshSession } from '@netlify/identity'

// Identity keeps the login in these two cookies. The access token in the first is good
// for an hour; the second holds what a new one is asked for with.
const ACCESS_COOKIE = 'nf_jwt'
const REFRESH_COOKIE = 'nf_refresh'

/** What is said when no login is left: the login's own error, and the sign-in page's notice. */
export const EXPIRED_NOTICE = 'Your login has expired. Sign in again.'

/** Identity won't renew this login any more; the user has to sign in again. */
export class LoginExpired extends Error {
  constructor() {
    super(EXPIRED_NOTICE)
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

/** Identity's client keeps the session here too, and would pick a dead one up again. */
const SESSION_KEY = 'gotrue.user'

/** A login giving up within this long is renewed early, rather than refused first. */
const SOON_MS = 60_000

const forgetCookie = (name: string) => {
  document.cookie = `${name}=; path=/; expires=Thu, 01 Jan 1970 00:00:00 GMT`
}

/** When the access token gives up, counted from now; null when it does not say. */
function untilExpiry(token: string): number | null {
  try {
    const payload = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')
    const { exp } = JSON.parse(atob(payload)) as { exp?: number }
    return typeof exp === 'number' ? exp * 1000 - Date.now() : null
  } catch {
    return null
  }
}

type Listener = () => void
const listeners = new Set<Listener>()

/** Hears that the login is gone for good, so that the app can ask to sign in again. */
export function onLoginExpired(listener: Listener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/**
 * Drops a login that is gone for good and tells the app, so that it asks to sign in again.
 * `logout()` is no use here: the server refuses it along with everything else, and a
 * session left behind is picked up again on the next load.
 */
export function expireLogin(): LoginExpired {
  forgetCookie(ACCESS_COOKIE)
  forgetCookie(REFRESH_COOKIE)
  localStorage.removeItem(SESSION_KEY)
  for (const listener of [...listeners]) listener()
  return new LoginExpired()
}

let renewal: Promise<void> | null = null

/**
 * Renews a login the server no longer accepted. `refused` is the access token it turned
 * down: when that has been replaced meanwhile there is nothing left to do, and requests
 * refused at the same time share one renewal. Throws `LoginExpired` if only signing in
 * again helps, and anything else if it is worth another try.
 */
export async function renewLogin(refused: string | null): Promise<void> {
  if (accessToken() !== refused) return
  await renew()
}

/**
 * Renews a login that is due to give up, ahead of any request meeting it. Nothing is thrown:
 * a login that cannot be renewed is left to the request that meets it, which sends it once
 * more and, failing that, asks to sign in again.
 */
export async function renewIfDue(): Promise<void> {
  const token = accessToken()
  const left = token ? untilExpiry(token) : null
  if (left === null || left > SOON_MS) return
  try {
    await renew()
  } catch {
    // The request that meets it hears about it instead.
  }
}

/** One renewal however many requests ask for it at once, and a report when it is hopeless. */
function renew(): Promise<void> {
  renewal ??= doRenew()
    .catch((e: unknown) => {
      if (e instanceof LoginExpired) expireLogin()
      throw e
    })
    .finally(() => {
      renewal = null
    })
  return renewal
}

async function doRenew(): Promise<void> {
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
