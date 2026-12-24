// A stand-in for the deployed site: requests are routed to the real functions by their own
// `config`, which run against Netlify's local Blobs server. Every test gets an empty site.
import { BlobsServer } from '@netlify/blobs/server'
import type { Config, Context } from '@netlify/functions'
import { AsyncLocalStorage } from 'node:async_hooks'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const ORIGIN = 'https://site.test'

export interface Person {
  id: string
  email: string
  roles?: string[]
}
export const alice: Person = { id: 'a11ce000-0000-4000-8000-000000000001', email: 'alice@example.com' }
export const bob: Person = { id: 'b0b00000-0000-4000-8000-000000000002', email: 'bob@example.com' }
export const admin: Person = { id: 'ad000000-0000-4000-8000-000000000003', email: 'admin@example.com', roles: ['admin'] }
export const nobody = null

// Identity hands a function the signed-in user in a global. Requests of different people may
// run side by side here, so each reads its own.
const signedIn = new AsyncLocalStorage<Person | null>()
Object.defineProperty(globalThis, 'netlifyIdentityContext', {
  configurable: true,
  get() {
    const person = signedIn.getStore()
    if (!person) return undefined
    const { id, email, roles = [] } = person
    return { url: `${ORIGIN}/.netlify/identity`, user: { sub: id, email, app_metadata: { provider: 'email', roles }, user_metadata: {} } }
  },
})

type Handler = (req: Request, context: Context) => Promise<Response | void>
export interface SiteFunction {
  name: string
  handler: Handler
  config: Config
  paths: string[]
  /** Undefined when the function takes any method. */
  methods?: string[]
}

const modules = import.meta.glob<{ default: Handler; config: Config }>('../../netlify/functions/*.ts', { eager: true })
const list = <T>(value: T | T[] | undefined): T[] => (value === undefined ? [] : Array.isArray(value) ? value : [value])

export const functions: SiteFunction[] = Object.entries(modules).map(([file, module]) => {
  const { path, method } = module.config as { path?: string | string[]; method?: string | string[] }
  return {
    name: file.replace(/^.*\/|\.ts$/g, ''),
    handler: module.default,
    config: module.config,
    paths: list(path),
    methods: method ? list(method) : undefined,
  }
})

/** Every function that would answer the request, with the parameters it would get. */
export function routesFor(method: string, url: URL): { fn: SiteFunction; params: Record<string, string> }[] {
  return functions.flatMap((fn) => {
    if (fn.methods && !fn.methods.includes(method)) return []
    for (const pathname of fn.paths) {
      const match = new URLPattern({ pathname }).exec({ pathname: url.pathname })
      if (!match) continue
      const params = Object.entries(match.pathname.groups).map(([key, value]) => [key, decodeURIComponent(value ?? '')])
      return [{ fn, params: Object.fromEntries(params) }]
    }
    return []
  })
}

interface CallOptions {
  json?: unknown
  body?: BodyInit
  headers?: Record<string, string>
  /** The page the request comes from: this site unless given, null for no Origin header. */
  origin?: string | null
}

/** Sends a request to the site as `person`. */
export async function call(person: Person | null, method: string, path: string, options: CallOptions = {}): Promise<Response> {
  const { json, body, origin = ORIGIN } = options
  const headers = new Headers(options.headers)
  if (origin) headers.set('origin', origin)
  if (json !== undefined) headers.set('content-type', 'application/json')
  const req = new Request(ORIGIN + path, { method, headers, body: json === undefined ? body : JSON.stringify(json) })
  const res = await answer(person, req)
  if (!res) throw new Error(`No function answers ${method} ${path}`)
  return res
}

/** Has the function a request is meant for answer it; null if there is none. */
export async function answer(person: Person | null, req: Request): Promise<Response | null> {
  const [route] = routesFor(req.method, new URL(req.url))
  if (!route) return null
  const res = await signedIn.run(person, () => route.fn.handler(req, { params: route.params } as unknown as Context))
  return res ?? new Response(null, { status: 202 })
}

/** Runs a scheduled function. */
export async function runScheduled(name: string): Promise<void> {
  const fn = functions.find((f) => f.name === name)
  if (!fn?.config.schedule) throw new Error(`${name} is not a scheduled function`)
  await fn.handler(new Request(ORIGIN), {} as Context)
}

export interface StorageRequest {
  method: string
  store: string
  key: string
}

/** What the functions did on the network since the test began. */
export const network = {
  /** Bodies of the requests that started a WhatsApp sync run. */
  runs: [] as { userId: string; at: number; signature: string }[],
  runStatus: 202,
  /** Called before each request to storage, to change something at an awkward moment. */
  beforeStorage: null as ((request: StorageRequest) => Promise<void> | void) | null,
  storageInFlight: 0,
  mostStorageInFlight: 0,
  /** Answers requests to other sites; without an answer they fail. */
  elsewhere: null as ((url: URL, init?: RequestInit) => Response | null) | null,
}

let server: BlobsServer
let directory: string
let blobsOrigin: string
let sites = 0
const realFetch = globalThis.fetch

// Netlify checks the condition of a conditional write and writes in one step. The local
// server does it in two, so writes to the same blob wait for each other here.
const writes = new Map<string, Promise<unknown>>()
function inTurn<T>(key: string, write: () => Promise<T>): Promise<T> {
  const turn = (writes.get(key) ?? Promise.resolve()).then(write, write)
  writes.set(key, turn)
  return turn
}

async function siteFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : input)
  if (url.origin === blobsOrigin) {
    const [, , store = '', ...key] = decodeURIComponent(url.pathname).split('/').filter((part, i) => i === 0 || !part.startsWith('region:'))
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
    await network.beforeStorage?.({ method, store: store.replace(/^site:/, ''), key: key.join('/') })
    network.mostStorageInFlight = Math.max(network.mostStorageInFlight, ++network.storageInFlight)
    try {
      return await (method === 'PUT' ? inTurn(url.pathname, () => realFetch(input, init)) : realFetch(input, init))
    } finally {
      network.storageInFlight--
    }
  }
  if (url.pathname === '/api/whatsapp/run') {
    network.runs.push(JSON.parse(String(init?.body)))
    return new Response(null, { status: network.runStatus })
  }
  const answered = network.elsewhere?.(url, init)
  if (answered) return answered
  throw new Error(`Unexpected request to ${url.href}`)
}

export async function startSite(): Promise<void> {
  directory = await mkdtemp(join(tmpdir(), 'imagehost-test-'))
  server = new BlobsServer({ directory, token: 'test' })
  const { port } = await server.start()
  blobsOrigin = `http://localhost:${port}`
  globalThis.fetch = siteFetch as typeof fetch
  process.env.URL = ORIGIN
  process.env.WHATSAPP_SESSION_KEY = '5e'.repeat(32)
}

export async function stopSite(): Promise<void> {
  globalThis.fetch = realFetch
  await server.stop()
  await rm(directory, { recursive: true, force: true })
}

export function resetSite(): void {
  const context = { edgeURL: blobsOrigin, uncachedEdgeURL: blobsOrigin, siteID: `site-${++sites}`, token: 'test', primaryRegion: 'us-east-2' }
  ;(globalThis as { netlifyBlobsContext?: string }).netlifyBlobsContext = Buffer.from(JSON.stringify(context)).toString('base64')
  Object.assign(network, { runs: [], runStatus: 202, beforeStorage: null, storageInFlight: 0, mostStorageInFlight: 0, elsewhere: null })
}
