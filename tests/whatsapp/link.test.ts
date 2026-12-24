import { DisconnectReason } from 'baileys'
import { describe, expect, it } from 'vitest'
import { blobAuthState, isPaired } from '../../netlify/lib/whatsapp/auth'
import { authStore, indexStore, messageStore, stateStore, waDataStore } from '../../netlify/lib/whatsapp/store'
import { someBytes } from '../support/media'
import { alice, bob, network } from '../support/site'
import { arrive, change, connect, connecting, image, items, linked, message, MINUTE, pass, putOnServers, SECOND, socket, sockets, START, startRun, stateOf, synced, until } from '../support/whatsapp'

const pairing = (state: object = {}) => stateStore().setJSON(alice.id, { phase: 'pairing', ...state })
/** What the phone's scan of the code leaves in the credentials. */
function pair() {
  const { creds } = socket().authState
  creds.me = { id: '491701234567:3@s.whatsapp.net', name: 'Alice' }
  creds.account = { details: Buffer.from('x') }
  socket().emit('creds.update', {})
}
const keysOf = async (person: typeof alice) =>
  (await Promise.all([stateStore(), authStore(), indexStore(), messageStore(), waDataStore()].map((s) => s.list({ prefix: person.id })))).flatMap((l) => l.blobs)

describe('pairing', () => {
  it('shows each QR code, reconnects when told to, and is linked', async () => {
    await pairing({ error: 'old' })
    connecting.then = (s) => s.emit('connection.update', { qr: 'first' })
    startRun()
    await until(async () => (await stateOf()).qr)
    const first = (await stateOf()).qr
    expect(first).toContain('<svg')
    expect(await stateOf()).not.toHaveProperty('error')
    socket().emit('connection.update', { qr: 'second' })
    await until(async () => (await stateOf()).qr !== first)

    pair()
    connecting.then = (s) => s.open()
    socket().close(DisconnectReason.restartRequired)
    await until(async () => (await stateOf()).phase === 'linked')
    expect(sockets).toHaveLength(2)
    const state = await stateOf()
    expect(state).toMatchObject({ me: { id: '491701234567:3@s.whatsapp.net', name: 'Alice' } })
    expect(state).not.toHaveProperty('qr')
    expect(Date.parse(state.linkedAt!) - START).toBeLessThan(10 * SECOND)
    expect(isPaired((await blobAuthState(alice.id)).state.creds)).toBe(true)
  })

  it('asks for one code when a phone number was given', async () => {
    await pairing({ phoneNumber: '4915112345678' })
    connecting.then = (s) => s.emit('connection.update', { qr: 'first' })
    startRun()
    await until(async () => (await stateOf()).pairingCode)
    expect(await stateOf()).toMatchObject({ pairingCode: 'CODE5678' })
    socket().requestPairingCode = async () => 'ANOTHER1'
    socket().emit('connection.update', { qr: 'second' })
    await pass(5 * SECOND)
    expect(await stateOf()).toMatchObject({ pairingCode: 'CODE5678' })
    expect(await stateOf()).not.toHaveProperty('qr')
  })

  it('leaves nothing but the reason when the code expires', async () => {
    await pairing()
    connecting.then = (s) => s.emit('connection.update', { qr: 'x' })
    const run = startRun()
    await until(async () => (await stateOf()).qr)
    socket().close(DisconnectReason.timedOut)
    await until(() => run.ended)
    expect(await stateOf()).toEqual({ phase: 'unlinked', error: 'The QR code expired. Try again.' })
    expect(await keysOf(alice)).toHaveLength(1)
  })

  it('is given up after five minutes', async () => {
    await pairing()
    connecting.then = (s) => s.emit('connection.update', { qr: 'x' })
    const run = startRun()
    await pass(5 * MINUTE - 10 * SECOND)
    expect(run.ended).toBe(false)
    await until(() => run.ended)
    expect((await stateOf()).phase).toBe('unlinked')
  })

  it('goes back to logged out when linking again is cancelled, and keeps the media', async () => {
    await pairing({ linkedAt: '2026-01-01T00:00:00Z' })
    await indexStore().setJSON(`${alice.id}/items/2026-04`, [{ id: 'x', sentAt: '2026-04-01', state: 'ready' }])
    connecting.then = (s) => s.emit('connection.update', { qr: 'x' })
    const run = startRun()
    await until(async () => (await stateOf()).qr)
    await change({ phase: 'logged-out' })
    await until(() => run.ended)
    expect(await stateOf()).toMatchObject({ phase: 'logged-out' })
    expect(await items()).toHaveLength(1)
  })
})

describe('the session', () => {
  it('is stored encrypted, and read back by the next run', async () => {
    await linked()
    const first = await blobAuthState(alice.id)
    const many = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`session-${i}`, Buffer.from(`secret-${i}`)]))
    await first.state.keys.set({ session: many })
    await first.state.keys.set({ session: { 'session-7': null } })
    await first.flush()
    for (const { key } of (await authStore().list()).blobs) {
      const raw = Buffer.from((await authStore().get(key, { type: 'arrayBuffer' }))!).toString('latin1')
      expect(raw).not.toMatch(/secret|491701234567/)
    }
    const next = await blobAuthState(alice.id)
    expect(next.state.creds.me?.name).toBe('Alice')
    const read = await next.state.keys.get('session', ['session-1', 'session-7', 'session-49'])
    expect(Object.fromEntries(Object.entries(read).map(([k, v]) => [k, Buffer.from(v).toString()]))).toEqual({ 'session-1': 'secret-1', 'session-49': 'secret-49' })
  })

  it('that is gone means logged out', async () => {
    await stateStore().setJSON(alice.id, { phase: 'linked' })
    const run = startRun()
    await until(() => run.ended)
    expect(sockets).toEqual([])
    expect(await stateOf()).toEqual({ phase: 'logged-out' })
  })

  it('ends when the phone removes the device, but the media stays', async () => {
    await linked()
    const run = await connect()
    arrive(message(image(await putOnServers(someBytes(50)))))
    await synced(1)
    socket().close(DisconnectReason.loggedOut)
    await until(() => run.ended)
    expect((await stateOf()).phase).toBe('logged-out')
    expect((await items()).map((i) => i.state)).toEqual(['ready'])
  })

  it('leaves nothing behind when the phone removes the device', async () => {
    await linked()
    const run = await connect()
    const { keys } = socket().authState
    await keys.set({ session: { a: Buffer.from('a') } })
    socket().emit('creds.update', {})
    socket().close(DisconnectReason.loggedOut)
    await until(() => run.ended)
    // Baileys may still have something to say.
    socket().emit('creds.update', {})
    await keys.set({ session: { b: Buffer.from('b') } })
    await pass(10 * SECOND)
    expect((await authStore().list()).blobs).toEqual([])
  })

  it('is written completely once storage works again', async () => {
    await linked()
    const auth = await blobAuthState(alice.id)
    network.beforeStorage = ({ method, store }) => {
      if (method === 'PUT' && store === 'whatsapp-auth') throw new Error('storage is down')
    }
    await auth.state.keys.set({ session: { early: Buffer.from('early') } })
    await pass(MINUTE)
    network.beforeStorage = null
    await auth.state.keys.set({ session: { late: Buffer.from('late') } })
    await auth.flush()
    const read = await (await blobAuthState(alice.id)).state.keys.get('session', ['early', 'late'])
    expect(Object.keys(read).sort()).toEqual(['early', 'late'])
  })
})

describe('unlinking', () => {
  it('logs the device out and deletes everything of that user', async () => {
    await linked()
    await linked({}, bob)
    const bobs = (await keysOf(bob)).length
    const run = await connect()
    arrive(message(image(await putOnServers(someBytes(50)))))
    await synced(1)
    await change({ phase: 'unlinking' })
    // Still to be written when everything is deleted.
    const { logout, authState } = socket()
    socket().logout = async () => {
      await authState.keys.set({ session: { a: Buffer.from('a') } })
      await logout()
    }
    await until(() => run.ended)
    await pass(10 * SECOND)
    expect(socket().loggedOut).toBe(true)
    expect(await keysOf(alice)).toEqual([])
    expect(await keysOf(bob)).toHaveLength(bobs)
  })

  it.each<[string, (s: import('../support/fake-socket').FakeSocket) => void, boolean]>([
    ['connects for it when no run is', (s) => s.open(), true],
    ['goes on when the phone has removed the device', (s) => s.close(DisconnectReason.loggedOut), false],
    ['does not wait for a connection for ever', () => {}, false],
  ])('%s', async (_, then, loggedOut) => {
    await linked({ phase: 'unlinking' })
    connecting.then = (s) => {
      void s.authState.keys.set({ session: { a: Buffer.from('a') } })
      then(s)
    }
    const run = startRun()
    expect(await until(() => run.ended)).toBeLessThanOrEqual(21 * SECOND)
    await pass(10 * SECOND)
    expect(socket().loggedOut).toBe(loggedOut)
    expect(await keysOf(alice)).toEqual([])
  })
})

describe('the lease', () => {
  it('lets only one run connect', async () => {
    await linked()
    const first = await connect()
    const second = startRun()
    await until(() => second.ended)
    expect(sockets).toHaveLength(1)
    expect((await stateOf()).runId).toBe(first.runId)
  })

  it('is renewed for as long as the run lasts', async () => {
    await linked({ watchedAt: new Date(START + 10 * MINUTE).toISOString() })
    const run = await connect()
    for (let i = 0; i < 6; i++) {
      await pass(MINUTE)
      const { leaseUntil } = await stateOf()
      expect(Date.parse(leaseUntil!)).toBeGreaterThan(Date.now())
    }
    expect(run.ended).toBe(false)
  })

  it('can be taken over from a run that died', async () => {
    await linked({ runId: 'dead', leaseUntil: new Date(START - SECOND).toISOString() })
    const run = await connect()
    expect((await stateOf()).runId).toBe(run.runId)
  })

  it('once lost, ends the run without touching what the next one wrote', async () => {
    await linked()
    const run = await connect()
    await change({ runId: 'next', leaseUntil: new Date(START + 10 * MINUTE).toISOString(), pending: 42 })
    await until(() => run.ended)
    expect(await stateOf()).toMatchObject({ runId: 'next', pending: 42 })
    expect(socket().ended).toBe(true)
  })

  it('is given back at the end', async () => {
    await linked()
    const run = await connect()
    await until(() => run.ended, 5 * MINUTE)
    const state = await stateOf()
    expect(state).toMatchObject({ phase: 'linked', pending: 0, waiting: 0 })
    for (const key of ['runId', 'leaseUntil', 'triggeredAt']) expect(state).not.toHaveProperty(key)
  })
})

describe('a run', () => {
  it('ends two minutes after the last news', async () => {
    await linked()
    const run = await connect()
    await pass(100 * SECOND)
    arrive(message({ conversation: 'hello' }))
    await pass(100 * SECOND)
    expect(run.ended).toBe(false)
    expect(await until(() => run.ended)).toBeLessThan(50 * SECOND)
  })

  it('stays while somebody watches, but ends before Netlify would kill it', async () => {
    await linked()
    const run = await connect()
    while (!run.ended && Date.now() - START < 20 * MINUTE) {
      await change({ watchedAt: new Date().toISOString() })
      await pass(MINUTE)
    }
    expect(run.ended).toBe(true)
    expect(Date.now() - START).toBeGreaterThan(13 * MINUTE)
    expect(Date.now() - START).toBeLessThan(15 * MINUTE)
  })

  it('reconnects when the connection drops, and gives up after the sixth time', async () => {
    await linked()
    const run = await connect()
    connecting.then = (s) => s.close(DisconnectReason.connectionLost)
    socket().close(DisconnectReason.connectionLost)
    await until(() => run.ended, 5 * MINUTE)
    expect(sockets).toHaveLength(6)
    expect(await stateOf()).toMatchObject({ phase: 'linked', error: 'Could not stay connected to WhatsApp (408)' })
  })

  it('leaves the connection to another client that took over', async () => {
    await linked()
    const run = await connect()
    socket().close(DisconnectReason.connectionReplaced)
    await until(() => run.ended)
    expect(sockets).toHaveLength(1)
    expect((await stateOf()).phase).toBe('linked')
  })

  it('survives storage that fails now and then', async () => {
    await linked()
    await connect()
    const file = await putOnServers(someBytes(50))
    let failures = 0
    network.beforeStorage = ({ method, store }) => {
      if (method === 'PUT' && store === 'whatsapp-index' && failures < 2) throw new Error(`storage is down ${++failures}`)
    }
    arrive(message(image(file)))
    await until(() => failures === 2, MINUTE).catch(() => {})
    network.beforeStorage = null
    await synced(1)
  })
})
