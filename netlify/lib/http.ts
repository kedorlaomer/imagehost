import { AuthError, getUser, verifyRequestOrigin, type User } from '@netlify/identity'

export const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } })

export const error = (status: number, message: string) => json({ error: message }, status)

/** Resolves the signed-in Identity user from the nf_jwt cookie, or returns a 401 response. */
export async function requireUser(): Promise<User | Response> {
  const user = await getUser()
  return user ?? error(401, 'Not signed in')
}

export const ADMIN_ROLE = 'admin'

export const isAdmin = (user: User) => !!user.roles?.includes(ADMIN_ROLE)

/**
 * Resolves the signed-in user and requires the Identity role `admin`. Roles come from
 * the verified JWT, so a role granted in the Netlify UI applies from the next login or
 * token refresh (at most an hour), and the same holds for a role taken away.
 */
export async function requireAdmin(): Promise<User | Response> {
  const user = await requireUser()
  if (user instanceof Response) return user
  return isAdmin(user) ? user : error(403, 'Admins only')
}

/**
 * Rejects cross-origin state-changing requests. The auth cookie is SameSite=Lax, which
 * already blocks most CSRF, but checking Origin as well costs nothing.
 */
export function checkOrigin(req: Request): Response | null {
  try {
    verifyRequestOrigin(req)
    return null
  } catch (e) {
    if (e instanceof AuthError) return error(403, 'Cross-origin request refused')
    throw e
  }
}

/** Parses a JSON object body, or returns a 400 response. */
export async function readJson<T extends object>(req: Request): Promise<Partial<T> | Response> {
  try {
    const body = await req.json()
    if (body && typeof body === 'object' && !Array.isArray(body)) return body as Partial<T>
  } catch {
    // Answered below.
  }
  return error(400, 'Invalid JSON')
}
