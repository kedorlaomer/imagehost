import { BufferJSON, initAuthCreds, proto, type AuthenticationCreds, type AuthenticationState, type SignalDataTypeMap } from 'baileys'
import { authStore, deletePrefix, deleteSession, seal, unseal, writeAll } from './store'

// Baileys keeps thousands of small Signal records (pre-keys, sessions, message secrets).
// One blob each would be slow on a function's first connect, so each key type is split
// into 16 shards by a hash of the id, held in memory while connected and written back
// at most once per FLUSH_MS (and on close). Every blob is sealed with the session key.
const SHARDS = 16
const FLUSH_MS = 2000

// Baileys keeps the secret of every message it sees, a full history sync included
// (hundreds of thousands), to decrypt later reactions, poll votes and edits of those
// messages. Nothing here reads those, and holding and re-sealing them took a run close
// to its memory limit, so they are not kept.
const UNKEPT: ReadonlySet<string> = new Set(['message-secret'])

type Shard = Record<string, unknown>
type KeyType = keyof SignalDataTypeMap

const credsKey = (userId: string) => `${userId}/creds`
const keysPrefix = (userId: string) => `${userId}/keys/`
const shardKey = (userId: string, type: string, shard: number) => `${userId}/keys/${type}/${shard.toString(16)}`

function shardOf(id: string): number {
  let hash = 0
  for (let i = 0; i < id.length; i++) hash = (hash * 31 + id.charCodeAt(i)) | 0
  return (hash >>> 0) % SHARDS
}

const encode = (value: unknown) => JSON.stringify(value, BufferJSON.replacer)
const decode = <T>(text: string) => JSON.parse(text, BufferJSON.reviver) as T

async function readSealed<T>(key: string): Promise<T | null> {
  const sealed = await authStore().get(key, { type: 'arrayBuffer' })
  return sealed ? decode<T>(unseal(sealed, key)) : null
}

async function writeSealed(key: string, value: unknown): Promise<void> {
  await authStore().set(key, seal(encode(value), key))
}

/**
 * Whether the credentials belong to a paired device. Baileys sets `registered` only when
 * pairing by code; a QR pairing leaves it false. What every completed pairing leaves
 * behind is the device's own JID and the account's signed device identity.
 */
export const isPaired = (creds: AuthenticationCreds) => !!creds.me?.id && !!creds.account

export interface BlobAuthState {
  state: AuthenticationState
  saveCreds: () => Promise<void>
  /** Writes every changed shard now. Those that can't be written are kept for the next time. */
  flush: () => Promise<void>
  /** Deletes the session for good: whatever is still to be written, or changes later, is not. */
  discard: () => Promise<void>
}

export async function blobAuthState(userId: string): Promise<BlobAuthState> {
  const creds = (await readSealed<AuthenticationCreds>(credsKey(userId))) ?? initAuthCreds()
  const shards = new Map<string, Promise<Shard>>()
  const dirty = new Set<string>()
  let timer: ReturnType<typeof setTimeout> | undefined
  let discarded = false
  let writing: Promise<unknown> = Promise.resolve()

  /** Writes one after another, so a slow write can't be overtaken by a later one. */
  const inTurn = (write: () => Promise<void>): Promise<void> => {
    const next = writing.then(() => (discarded ? undefined : write()))
    writing = next.catch(() => {})
    return next
  }

  const load = (type: KeyType, shard: number) => {
    const key = shardKey(userId, type, shard)
    let loaded = shards.get(key)
    if (!loaded) {
      loaded = readSealed<Shard>(key).then((data) => data ?? {})
      shards.set(key, loaded)
    }
    return loaded
  }

  const flush = () => {
    clearTimeout(timer)
    timer = undefined
    return inTurn(async () => {
      const keys = [...dirty]
      dirty.clear()
      await writeAll(keys, async (key) => writeSealed(key, await shards.get(key)!), (key) => dirty.add(key))
    })
  }

  const discard = async () => {
    discarded = true
    clearTimeout(timer)
    await writing
    await deleteSession(userId)
  }

  const state: AuthenticationState = {
    creds,
    keys: {
      async get(type, ids) {
        const result: { [id: string]: SignalDataTypeMap[typeof type] } = {}
        if (UNKEPT.has(type)) return result
        for (const id of ids) {
          let value = (await load(type, shardOf(id)))[id]
          if (value === undefined || value === null) continue
          if (type === 'app-state-sync-key') value = proto.Message.AppStateSyncKeyData.fromObject(value as object)
          result[id] = value as SignalDataTypeMap[typeof type]
        }
        return result
      },
      async set(data) {
        for (const type of Object.keys(data) as KeyType[]) {
          if (UNKEPT.has(type)) continue
          for (const [id, value] of Object.entries(data[type] ?? {})) {
            const shard = shardOf(id)
            const records = await load(type, shard)
            if (value === null || value === undefined) delete records[id]
            else records[id] = value
            dirty.add(shardKey(userId, type, shard))
          }
        }
        timer ??= setTimeout(() => void flush().catch((e) => console.error('whatsapp: key flush failed', e)), FLUSH_MS)
      },
      async clear() {
        shards.clear()
        dirty.clear()
        await deletePrefix(authStore(), keysPrefix(userId))
      },
      async *list(type) {
        if (UNKEPT.has(type)) return
        for (let shard = 0; shard < SHARDS; shard++) {
          for (const entry of Object.entries(await load(type, shard))) yield entry as [string, SignalDataTypeMap[typeof type]]
        }
      },
      async *listIds(type) {
        if (UNKEPT.has(type)) return
        for (let shard = 0; shard < SHARDS; shard++) yield* Object.keys(await load(type, shard))
      },
    },
  }

  return { state, saveCreds: () => inTurn(() => writeSealed(credsKey(userId), creds)), flush, discard }
}
