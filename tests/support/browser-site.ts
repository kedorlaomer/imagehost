// The site of tests/support/site.ts, served to a real browser: the built app, the functions
// and Identity. Loaded through Vite, since the functions are (see tests/browser/fixtures.ts).
import { admin as identityAdmin } from '@netlify/identity'
import { readFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:https'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { extname, join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream } from 'node:stream/web'
import { Identity } from './identity'
import { admin, alice, answer, bob, resetSite, startSite, stopSite } from './site'

export * as labels from '../../netlify/lib/labels'
export * as storage from '../../netlify/lib/storage'
export * as whatsapp from '../../netlify/lib/whatsapp/store'
export * from './media'
export { admin, alice, bob, network } from './site'

export interface SeenRequest {
  method: string
  path: string
}

export let identity: Identity
/** Every request the browser made since the test began. */
export let requests: SeenRequest[] = []
/** Functions that threw, which no test means to happen. */
export let failures: unknown[] = []
/** What goes wrong or takes long: awaited before a request is answered; a status answers it. */
export const trouble = { on: null as ((request: SeenRequest) => Promise<number | void> | number | void) | null }

const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css' }
let server: Server
let origin: string
let appDirectory: string
let answering = 0

async function readBody(req: IncomingMessage): Promise<Uint8Array<ArrayBuffer> | undefined> {
  const parts: Buffer[] = []
  for await (const part of req) parts.push(part as Buffer)
  return parts.length ? new Uint8Array(Buffer.concat(parts)) : undefined
}

async function appFile(pathname: string): Promise<Response> {
  const name = extname(pathname) ? pathname : '/index.html'
  try {
    return new Response(await readFile(join(appDirectory, name)), { headers: { 'content-type': TYPES[extname(name)] ?? 'application/octet-stream' } })
  } catch {
    return new Response('Not found', { status: 404 })
  }
}

async function respond(req: IncomingMessage): Promise<Response | null> {
  const url = new URL(req.url!, origin)
  const seen = { method: req.method!, path: url.pathname }
  requests.push(seen)
  const body = await readBody(req)
  const status = await trouble.on?.(seen)
  if (status) return Response.json({ error: `Trouble (${status})` }, { status })

  const headers = new Headers(Object.entries(req.headers).map(([key, value]): [string, string] => [key, String(value)]))
  const request = new Request(url, { method: req.method, headers, body })
  if (url.pathname.startsWith('/.netlify/identity')) return identity.down ? null : identity.handle(request)
  const token = /(?:^|; )nf_jwt=([^;]*)/.exec(req.headers.cookie ?? '')?.[1]
  return (await answer(identity.personOf(token && decodeURIComponent(token)), request)) ?? appFile(url.pathname)
}

async function serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
  answering++
  try {
    const response = await respond(req)
    // No answer at all, as when the network is down.
    if (!response) return void req.socket.destroy()
    res.writeHead(response.status, Object.fromEntries(response.headers))
    if (response.body) await pipeline(Readable.fromWeb(response.body as ReadableStream), res)
    else res.end()
  } catch (e) {
    // The browser went away meanwhile, or a function failed.
    if (!req.destroyed && !res.headersSent) failures.push(e)
    if (res.headersSent) res.destroy()
    else res.writeHead(500).end()
  } finally {
    answering--
  }
}

export async function start(options: { app: string; key: string; cert: string }): Promise<string> {
  await startSite()
  // The functions log what admins do.
  console.log = () => {}
  appDirectory = options.app
  server = createServer({ key: options.key, cert: options.cert }, (req, res) => void serve(req, res))
  await new Promise<void>((resolve) => server.listen(0, 'localhost', resolve))
  return (origin = `https://localhost:${(server.address() as AddressInfo).port}`)
}

export async function stop(): Promise<void> {
  server.closeAllConnections()
  server.close()
  await stopSite()
}

/** An empty site with three accounts, once the last test's requests are through. */
export async function reset(): Promise<void> {
  trouble.on = null
  while (answering > 0) await new Promise((resolve) => setTimeout(resolve, 5))
  resetSite()
  requests = []
  failures = []
  identity = new Identity()
  const people = [alice, bob, admin]
  for (const person of people) identity.add(person)
  identityAdmin.listUsers = async () => people as Awaited<ReturnType<typeof identityAdmin.listUsers>>
}
