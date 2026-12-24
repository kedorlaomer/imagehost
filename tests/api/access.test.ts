import { describe, expect, it } from 'vitest'
import { admin, alice, call, functions, nobody, ORIGIN, routesFor } from '../support/site'

// Who may call each function. A new function has to be added here, or the first test fails.
//   user    signed in                      token   anybody holding the upload's token
//   admin   signed in with the admin role  signed  only the other functions, by signature
//   public  anybody                        schedule  Netlify's scheduler, no URL
type Access = 'user' | 'admin' | 'public' | 'token' | 'signed' | 'schedule'
const ACCESS: Record<string, Access> = {
  'admin-label-choices': 'admin',
  'admin-label-delete': 'admin',
  'admin-label-items': 'admin',
  'admin-label-items-anywhere': 'admin',
  'admin-label-publication': 'admin',
  'admin-labels-list': 'admin',
  'admin-labels-of': 'admin',
  'admin-media-content': 'admin',
  'admin-media-delete': 'admin',
  'admin-media-list': 'admin',
  'admin-media-thumbnail': 'admin',
  'album-page': 'public',
  'anon-upload-chunk': 'token',
  'anon-upload-complete': 'token',
  'anon-upload-create': 'public',
  'anon-upload-thumbnail': 'token',
  cleanup: 'schedule',
  label: 'user',
  'label-items': 'user',
  'label-publication': 'user',
  'label-publication-rotate': 'user',
  labels: 'user',
  me: 'user',
  'media-content': 'user',
  'media-delete': 'user',
  'media-list': 'user',
  'media-thumbnail': 'user',
  'public-album': 'public',
  'public-feed': 'public',
  'public-media': 'public',
  'upload-chunk': 'user',
  'upload-complete': 'user',
  'upload-create': 'user',
  'upload-status': 'user',
  'upload-thumbnail': 'user',
  'whatsapp-chats': 'user',
  'whatsapp-content': 'user',
  'whatsapp-daily': 'schedule',
  'whatsapp-hourly': 'schedule',
  'whatsapp-import': 'user',
  'whatsapp-link': 'user',
  'whatsapp-media': 'user',
  'whatsapp-retry': 'user',
  'whatsapp-run': 'signed',
  'whatsapp-send': 'user',
  'whatsapp-send-status': 'user',
  'whatsapp-status': 'user',
  'whatsapp-thumbnail': 'user',
  'whatsapp-unlink': 'user',
}

const MEDIA_ID = '00my1cn1qp90f23ff855057bfe'
const LABEL_ID = '0123456789abcdef'
const PUBLICATION_ID = '0123456789abcdef'.repeat(2)

/** A well-formed URL for a route, so that a refusal is about the caller and not the URL. */
function samplePath(path: string): string {
  const id = /labels/.test(path) ? LABEL_ID : /whatsapp|public|feeds|albums/.test(path) ? PUBLICATION_ID : MEDIA_ID
  const values: Record<string, string> = { id, owner: alice.id, kind: 'feed', index: '0', media: MEDIA_ID, part: 'content' }
  return path.replace(/:(\w+)/g, (_, name: string) => values[name] ?? `missing-${name}`)
}

const READS = ['GET', 'HEAD']
const routes = functions.flatMap((fn) =>
  fn.paths.flatMap((path) =>
    (fn.methods ?? ['GET', 'HEAD']).map((method) => ({ name: fn.name, access: ACCESS[fn.name], method, path: samplePath(path) })),
  ),
)
const of = (...access: Access[]) => routes.filter((r) => access.includes(r.access))
const send = (person: typeof alice | null, { method, path }: { method: string; path: string }, origin?: string | null) =>
  call(person, method, path, { origin, ...(READS.includes(method) ? {} : { json: {} }) })

it('names who may call every function, and no function that is gone', () => {
  expect(functions.map((f) => f.name).sort()).toEqual(Object.keys(ACCESS).sort())
})

it('gives every function a URL or a schedule', () => {
  for (const fn of functions) expect(fn.paths.length > 0, fn.name).toBe(ACCESS[fn.name] !== 'schedule')
})

describe('without signing in', () => {
  it.each(of('user', 'admin'))('$method $path is 401', async (route) => {
    const res = await send(nobody, route)
    expect(res.status).toBe(401)
    expect(res.headers.get('cache-control')).toBe('no-store')
  })
})

describe('without the admin role', () => {
  it.each(of('admin'))('$method $path is 403', async (route) => {
    expect((await send(alice, route)).status).toBe(403)
  })
})

describe('from another site', () => {
  const writes = of('user', 'admin', 'token', 'public').filter((r) => !READS.includes(r.method))
  it.each(writes)('$method $path is 403', async (route) => {
    expect((await send(admin, route, 'https://evil.example')).status).toBe(403)
    expect((await send(admin, route, null)).status).toBe(403)
  })
})

it('sends every request to one function only', () => {
  for (const { path } of routes) {
    for (const method of ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']) {
      const names = routesFor(method, new URL(ORIGIN + path)).map((r) => r.fn.name)
      expect(names.length, `${method} ${path}: ${names.join()}`).toBeLessThanOrEqual(1)
    }
  }
})

it('turns away writes to the routes that take any method', async () => {
  for (const fn of functions.filter((f) => f.paths.length && !f.methods && ACCESS[f.name] !== 'public')) {
    // Without a stored item some answer 404 first; what matters is that nothing accepts it.
    for (const path of fn.paths) expect([404, 405]).toContain((await call(admin, 'POST', samplePath(path))).status)
  }
})

it('limits how fast anybody can upload without an account', () => {
  for (const name of ['anon-upload-create', 'anon-upload-chunk']) {
    expect(functions.find((f) => f.name === name)!.config, name).toMatchObject({ rateLimit: { aggregateBy: ['ip', 'domain'] } })
  }
})

it('says who is signed in, and whether they are an admin', async () => {
  expect(await (await call(alice, 'GET', '/api/me')).json()).toEqual({ id: alice.id, email: alice.email, isAdmin: false })
  expect(await (await call(admin, 'GET', '/api/me')).json()).toMatchObject({ id: admin.id, isAdmin: true })
})
