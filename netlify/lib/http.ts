import { AuthError, getUser, verifyRequestOrigin, type User } from '@netlify/identity'

export const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } })

export const error = (status: number, message: string) => json({ error: message }, status)

/** Resolves the signed-in Identity user from the nf_jwt cookie, or returns a 401 response. */
export async function requireUser(): Promise<User | Response> {
  const user = await getUser()
  return user ?? error(401, 'Not signed in')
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
