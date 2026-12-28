// What `makeWASocket` returns in tests. Kept apart from whatsapp.ts, which imports Baileys,
// since this is what Baileys is mocked with.
import type { AuthenticationState, BaileysEventMap, BinaryNode, AnyMessageContent, proto } from 'baileys'

type Handler = (value: never) => unknown

export class FakeSocket {
  private handlers = new Map<string, Handler[]>()
  user: { id: string; name?: string } | undefined
  readonly authState: AuthenticationState
  /** Message ids the phone was asked to upload the media of again. */
  asked: string[] = []
  /** Message ids the phone was asked to send again as a whole. */
  askedToResend: string[] = []
  sent: { chat: string; content: AnyMessageContent }[] = []
  loggedOut = false
  ended = false
  resyncs: string[][] = []
  historyRequests: { count: number; before: number }[] = []

  constructor(readonly config: { auth: AuthenticationState; version: number[] }) {
    this.authState = config.auth
  }

  readonly ev = {
    on: (event: string, handler: Handler) => void this.handlers.set(event, [...(this.handlers.get(event) ?? []), handler]),
    emit: <E extends keyof BaileysEventMap>(event: E, value: BaileysEventMap[E]): boolean => {
      this.emit(event, value)
      return true
    },
  }

  emit<E extends keyof BaileysEventMap>(event: E, value: BaileysEventMap[E]): void {
    for (const handler of this.handlers.get(event) ?? []) handler(value as never)
  }

  open(): void {
    this.user = this.authState.creds.me as FakeSocket['user']
    this.emit('connection.update', { connection: 'open' })
  }

  close(statusCode: number): void {
    this.ended = true
    this.emit('connection.update', {
      connection: 'close',
      lastDisconnect: { error: Object.assign(new Error(`closed (${statusCode})`), { output: { statusCode } }) as never, date: new Date() },
    })
  }

  requestPairingCode = async (phoneNumber: string) => `CODE${phoneNumber.slice(-4)}`

  /** Set to make sending fail. */
  refuse: ((chat: string, content: AnyMessageContent) => Error | undefined) | null = null
  sendMessage = async (chat: string, content: AnyMessageContent) => {
    const error = this.refuse?.(chat, content)
    if (error) throw error
    this.sent.push({ chat, content })
  }

  sendNode = async (node: BinaryNode) => {
    if (this.ended) throw new Error('Connection Closed')
    this.asked.push(node.attrs.id)
  }

  sendPeerDataOperationMessage = async (request: proto.Message.IPeerDataOperationRequestMessage) => {
    if (this.ended) throw new Error('Connection Closed')
    this.askedToResend.push(...(request.placeholderMessageResendRequest ?? []).map((r) => r.messageKey!.id!))
    return `resend-${this.askedToResend.length}`
  }

  resyncAppState = async (collections: string[]) => {
    this.resyncs.push(collections)
    await this.authState.keys.set({ 'app-state-sync-version': { [collections[0]]: { version: 7, hash: Buffer.alloc(1), indexValueMap: {} } } } as never)
  }

  fetchMessageHistory = async (count: number, _key: unknown, before: number) => {
    this.historyRequests.push({ count, before })
    return 'request'
  }

  logout = async () => {
    this.loggedOut = true
  }

  end = () => {
    this.ended = true
  }
}

/** Every connection made since the test began, the last one last. */
export const sockets: FakeSocket[] = []
export const connecting = {
  /** What happens to a new connection: it opens, unless a test wants something else. */
  then: (socket: FakeSocket): void => socket.open(),
}

export function makeWASocket(config: ConstructorParameters<typeof FakeSocket>[0]): FakeSocket {
  const socket = new FakeSocket(config)
  sockets.push(socket)
  // Only once the caller has its handlers in place.
  setImmediate(() => connecting.then(socket))
  return socket
}
