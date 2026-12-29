import { accessToken, renewLogin } from './renewLogin'

/** A request the server refused, with the status it was answered with. */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message)
  }
}

/** Reads what a refused request said, and makes an `ApiError` of it. */
export async function failure(res: Response, init: RequestInit = {}, path = res.url): Promise<ApiError> {
  const body = (await res.json().catch(() => ({}))) as { error?: string }
  return new ApiError(body.error ?? `${init.method ?? 'GET'} ${path} failed (${res.status})`, res.status)
}

/**
 * A request to the API. A login the server has stopped accepting is renewed once and the
 * request sent again, which is safe because the server refuses a request before it has done
 * anything with it. A login that cannot be renewed is left to `renewLogin` to report, so the
 * app asks to sign in again instead of showing an error.
 */
export async function apiFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const send = () => fetch(path, { credentials: 'same-origin', ...init })
  const res = await send()
  if (res.status !== 401) return res
  const refused = accessToken()
  if (!refused) return res
  try {
    await renewLogin(refused)
  } catch {
    return res
  }
  return send()
}