import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { randomHex, sameSecret, sha256 } from '../../netlify/lib/crypto'
import { isMediaId, isOwnerId, newMediaId } from '../../netlify/lib/storage'
import { copiedItemIdFor, isItemId, itemIdFor, seal, unseal } from '../../netlify/lib/whatsapp/store'

beforeEach(() => void vi.stubEnv('WHATSAPP_SESSION_KEY', 'ab'.repeat(32)))
afterEach(() => void vi.unstubAllEnvs())

describe('a sealed WhatsApp session', () => {
  it('opens again where it was stored', () => {
    const sealed = seal('geheim ✓', 'alice/creds')
    expect(Buffer.from(sealed).toString('latin1')).not.toContain('geheim')
    expect(unseal(sealed, 'alice/creds')).toBe('geheim ✓')
  })

  it('looks different every time', () => {
    expect(Buffer.from(seal('x', 'c')).equals(Buffer.from(seal('x', 'c')))).toBe(false)
  })

  it('does not open for another user, with another key, or when changed', () => {
    const sealed = seal('x', 'alice/creds')
    expect(() => unseal(sealed, 'bob/creds')).toThrow()
    for (const position of [0, 12, 28]) {
      const changed = Buffer.from(sealed.slice(0))
      changed[position] ^= 1
      expect(() => unseal(Uint8Array.from(changed).buffer, 'alice/creds'), `byte ${position}`).toThrow()
    }
    vi.stubEnv('WHATSAPP_SESSION_KEY', 'cd'.repeat(32))
    expect(() => unseal(sealed, 'alice/creds')).toThrow()
  })

  it.each(['', 'ab', 'zz'.repeat(32)])('needs a proper key, not %j', (key) => {
    vi.stubEnv('WHATSAPP_SESSION_KEY', key)
    expect(() => seal('x', 'c')).toThrow('WHATSAPP_SESSION_KEY')
  })
})

it('hashes, compares and draws secrets', async () => {
  expect(await sha256('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
  expect(await sameSecret('a', 'a')).toBe(true)
  expect(await sameSecret('a', 'b')).toBe(false)
  expect(randomHex(24)).toMatch(/^[0-9a-f]{48}$/)
  expect(new Set(Array.from({ length: 100 }, () => randomHex(8))).size).toBe(100)
})

describe('ids', () => {
  it('of media are valid, and sort by time', () => {
    vi.useFakeTimers({ now: new Date('2026-01-01') })
    const first = newMediaId()
    vi.setSystemTime(new Date('2026-01-02'))
    const second = newMediaId()
    vi.useRealTimers()
    expect(isMediaId(first)).toBe(true)
    expect(first < second).toBe(true)
  })

  it('leave no way out of a user’s own storage', () => {
    for (const id of [undefined, '', '..', 'a/b', '../00my1cn1qp90f23ff855057bfe', '00my1cn1qp90f23ff855057bfe\n']) expect(isMediaId(id)).toBe(false)
    for (const id of [undefined, '', 'Anonymous', '../anonymous', 'a11ce000-0000-4000-8000-00000000000']) expect(isOwnerId(id)).toBe(false)
    expect(isOwnerId('anonymous')).toBe(true)
  })

  it('of WhatsApp messages differ by chat, sender and direction', async () => {
    const ids = await Promise.all([itemIdFor('c', false, 'm'), itemIdFor('d', false, 'm'), itemIdFor('c', true, 'm'), itemIdFor('c', false, 'm', 'p')])
    expect(new Set(ids).size).toBe(4)
    expect(ids.every(isItemId)).toBe(true)
    expect(await itemIdFor('c', false, 'm', null)).toBe(ids[0])
  })

  it('of a copied message are found whichever way its sender was named', async () => {
    const known = await itemIdFor('g', false, 'm', 'p2')
    expect(await copiedItemIdFor('g', false, 'm', ['p1', 'p2', null], (id) => id === known)).toBe(known)
    expect(await copiedItemIdFor('g', false, 'm', ['p1', 'p2'], () => false)).toBe(await itemIdFor('g', false, 'm', 'p1'))
  })
})
