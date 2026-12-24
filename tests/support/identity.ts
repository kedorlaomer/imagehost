// A stand-in for Netlify Identity, as far as the browser talks to it.
import type { Person } from './site'

interface Account extends Person {
  password: string
  confirmed: boolean
}

const LIFETIME_S = 3600
const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
const reply = (body: object, status = 200) => Response.json(body, { status })

export class Identity {
  private accounts: Account[] = []
  private access = new Map<string, Account>()
  private refresh = new Map<string, Account>()
  /** Tokens sent by mail: what they are for, and whose they are. */
  private mailed = new Map<string, { type: string; account: Account }>()
  private serial = 0
  /** Not reachable: requests to it fail as if the network was down. */
  down = false
  /** How many times a login was renewed. */
  renewals = 0

  add(person: Person, password = 'correct horse', confirmed = true): void {
    this.accounts.push({ ...person, password, confirmed })
  }

  /** A fresh login, as the two cookies hold it. */
  login({ id }: Person): { access_token: string; refresh_token: string } {
    const account = this.accounts.find((a) => a.id === id)!
    const n = ++this.serial
    const claims = { sub: id, email: account.email, exp: Math.floor(Date.now() / 1000) + LIFETIME_S, n }
    const access_token = `${encode({ alg: 'HS256' })}.${encode(claims)}.signature`
    const refresh_token = `refresh-${n}`
    this.access.set(access_token, account)
    this.refresh.set(refresh_token, account)
    return { access_token, refresh_token }
  }

  /** Who an access token belongs to, while it is good. */
  personOf(token: string | undefined): Person | null {
    return (token && this.access.get(token)) || null
  }

  /** Every login has to be renewed before it works again. */
  expireLogins(): void {
    this.access.clear()
  }

  /** No login can even be renewed: everybody has to sign in again. */
  endSessions(): void {
    this.access.clear()
    this.refresh.clear()
  }

  /** The link in the last mail to an address, as the hash it opens the site with. */
  linkFor(email: string): string {
    const [token, { type }] = [...this.mailed].filter(([, m]) => m.account.email === email).at(-1)!
    return `#${type === 'signup' ? 'confirmation' : 'recovery'}_token=${token}`
  }

  private mail(type: string, account: Account): void {
    this.mailed.set(`mail-${++this.serial}`, { type, account })
  }

  private userOf({ id, email, roles = [], confirmed }: Account) {
    const at = '2026-01-01T00:00:00Z'
    return {
      id,
      email,
      created_at: at,
      ...(confirmed ? { confirmed_at: at } : {}),
      app_metadata: { provider: 'email', roles },
      user_metadata: { full_name: email.split('@')[0] },
    }
  }

  private session(account: Account) {
    return { ...this.login(account), token_type: 'bearer', expires_in: LIFETIME_S }
  }

  async handle(req: Request): Promise<Response> {
    const url = new URL(req.url)
    const path = url.pathname.replace('/.netlify/identity', '')
    const account = this.access.get(req.headers.get('authorization')?.replace('Bearer ', '') ?? '')
    const text = await req.text()

    if (path === '/token') {
      const form = new URLSearchParams(text)
      if (form.get('grant_type') === 'refresh_token') {
        const token = form.get('refresh_token') ?? ''
        const owner = this.refresh.get(token)
        if (!owner) return reply({ error: 'invalid_grant', error_description: 'Invalid Refresh Token' }, 400)
        // Each can be used once.
        this.refresh.delete(token)
        this.renewals++
        return reply(this.session(owner))
      }
      const found = this.accounts.find((a) => a.email === form.get('username') && a.password === form.get('password') && a.confirmed)
      return found ? reply(this.session(found)) : reply({ error: 'invalid_grant', error_description: 'No user found with that email, or password invalid.' }, 400)
    }
    if (path === '/authorize') {
      const { access_token, refresh_token } = this.login(this.accounts[0])
      const hash = new URLSearchParams({ access_token, refresh_token, expires_in: String(LIFETIME_S), token_type: 'bearer' })
      return new Response(null, { status: 302, headers: { location: `/#${hash}` } })
    }
    const body = text ? JSON.parse(text) : {}
    if (path === '/signup') {
      this.add({ id: `c0c00000-0000-4000-8000-${String(++this.serial).padStart(12, '0')}`, email: body.email }, body.password, false)
      const created = this.accounts.at(-1)!
      this.mail('signup', created)
      return reply(this.userOf(created))
    }
    if (path === '/recover') {
      const found = this.accounts.find((a) => a.email === body.email)
      if (found) this.mail('recovery', found)
      return reply({})
    }
    if (path === '/verify') {
      const mail = this.mailed.get(body.token)
      if (mail?.type !== body.type) return reply({ code: 404, msg: 'This link has expired or was already used' }, 404)
      this.mailed.delete(body.token)
      mail!.account.confirmed = true
      return reply(this.session(mail!.account))
    }
    if (!account) return reply({ code: 401, msg: 'This endpoint requires a Bearer token' }, 401)
    if (path === '/logout') {
      for (const tokens of [this.access, this.refresh]) for (const [token, owner] of tokens) if (owner === account) tokens.delete(token)
      return new Response(null, { status: 204 })
    }
    if (path === '/user') {
      if (body.password) account.password = body.password
      return reply(this.userOf(account))
    }
    return reply({ code: 404, msg: 'Not found' }, 404)
  }
}
