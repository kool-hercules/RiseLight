import { DurableObject } from 'cloudflare:workers'
import {
  CLOSE, FRESH_MS, PING, PONG, SOCKET_PROTOCOL,
  type NurseryMessage, type NurseryStatus, type ServiceMessage
} from '../../../utils/connectionProtocol'
import type { Env } from './index'

export const DEVICE_HEADER = 'x-riselight-device'
export const ISSUED_HEADER = 'x-riselight-issued'

export const SOCKET_LIFETIME_MS = 12 * 60 * 60_000
export const WAKE_REPEAT_MS = 5_000
export const WAKE_REPEAT_FOR_MS = 60_000
export const MESSAGE_LIMIT_BYTES = 32 * 1024
export const MESSAGES_PER_MINUTE = 60

/** Kept with the socket, so it survives the object being put to sleep. */
interface Session {
  device: string
  openedAt: number
  heardAt: number
  asleep: boolean
  /** The minute being counted against MESSAGES_PER_MINUTE. */
  countedFrom: number
  count: number
}

/** A phone needs the nursery in LiveKit. Open until the nursery says it is there. */
interface Wake {
  id: string
  sentAt: number
  repeatUntil: number
}

const sessionOf = (socket: WebSocket): Session => socket.deserializeAttachment() as Session

/**
 * One nursery. Holds the iPad's socket and at most one open wake.
 *
 * The object may be put to sleep, restarted or moved between any two events,
 * so nothing is remembered in memory. Who is connected is kept with the socket;
 * the open wake and the time of the last access change are in storage. Events
 * don't interleave while storage is being read or written.
 */
export class NurseryConnection extends DurableObject<Env> {
  constructor(state: DurableObjectState, env: Env) {
    super(state, env)
    state.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING, PONG))
  }

  /** Opens the iPad's socket. index.ts has checked the ticket. */
  override async fetch(request: Request): Promise<Response> {
    const device = request.headers.get(DEVICE_HEADER)
    const issuedAt = Number(request.headers.get(ISSUED_HEADER))
    if (!device || !issuedAt) return new Response(null, { status: 400 })
    // Refuses a ticket from before the last access change, one already used,
    // and one overtaken by a newer connection. Any of them can ask again.
    if (issuedAt <= (await this.ctx.storage.get<number>('ticketsAfter') ?? 0)) return new Response(null, { status: 401 })
    await this.ctx.storage.put('ticketsAfter', issuedAt)

    this.closeAll(CLOSE.replaced, 'connected again')
    const { 0: client, 1: server } = new WebSocketPair()
    const now = Date.now()
    this.ctx.acceptWebSocket(server)
    server.serializeAttachment({ device, openedAt: now, heardAt: now, asleep: false, countedFrom: now, count: 0 } satisfies Session)
    this.send(server, { type: 'welcome', ...await this.repeatWake(now) })
    await this.setTimer()
    return new Response(null, { status: 101, webSocket: client, headers: { 'sec-websocket-protocol': SOCKET_PROTOCOL } })
  }

  override async webSocketMessage(socket: WebSocket, data: string | ArrayBuffer): Promise<void> {
    if (socket.readyState !== WebSocket.OPEN) return
    const size = typeof data === 'string' ? new TextEncoder().encode(data).length : data.byteLength
    if (size > MESSAGE_LIMIT_BYTES) return socket.close(CLOSE.tooLarge, 'message too large')

    const now = Date.now()
    const session = sessionOf(socket)
    if (now - session.countedFrom >= 60_000) Object.assign(session, { countedFrom: now, count: 0 })
    session.count++
    session.heardAt = now
    socket.serializeAttachment(session)
    if (session.count > MESSAGES_PER_MINUTE) return socket.close(CLOSE.tooManyMessages, 'too many messages')

    let message: NurseryMessage | null = null
    try {
      message = typeof data === 'string' ? JSON.parse(data) as NurseryMessage | null : null
    } catch {
      // Ignored, like a type this version doesn't know: either side can be updated first.
    }
    if (message?.type === 'sleep') {
      const wake = await this.ctx.storage.get<Wake>('wake')
      if (wake) return this.send(socket, { type: 'wake', wakeId: wake.id })
      socket.serializeAttachment({ ...session, asleep: true })
      this.send(socket, { type: 'sleep-ok' })
    } else if (message?.type === 'awake') {
      socket.serializeAttachment({ ...session, asleep: false })
      const wake = await this.ctx.storage.get<Wake>('wake')
      if (!wake || message.wakeId !== wake.id) return
      await this.ctx.storage.delete('wake')
      await this.setTimer()
    }
  }

  /** A phone was given a LiveKit token. Stored before it is sent, so nothing that happens next can lose it. */
  async wake(): Promise<NurseryStatus> {
    const now = Date.now()
    const { id } = await this.ctx.storage.get<Wake>('wake') ?? { id: crypto.randomUUID() }
    await this.ctx.storage.put<Wake>('wake', { id, sentAt: now, repeatUntil: now + WAKE_REPEAT_FOR_MS })
    this.sendAll({ type: 'wake', wakeId: id })
    await this.setTimer()
    return this.status()
  }

  /** Our server asking on the iPad's behalf whether a wake would get through. */
  async check(): Promise<NurseryStatus> {
    this.sendAll({ type: 'checked', ...await this.repeatWake(Date.now()) })
    await this.setTimer()
    return this.status()
  }

  /** Someone lost access: refuse every ticket issued before `at`, and make whoever is connected ask for a new one. */
  async accessChanged(at: number): Promise<NurseryStatus> {
    await this.ctx.storage.put('ticketsAfter', Math.max(at, await this.ctx.storage.get<number>('ticketsAfter') ?? 0))
    this.closeAll(CLOSE.accessChanged, 'access changed')
    return this.status()
  }

  status(): NurseryStatus {
    // A tablet that lost power leaves its socket open for a while, so an open
    // socket proves nothing. Having heard from it does.
    const here = this.open().find(socket => {
      const answered = this.ctx.getWebSocketAutoResponseTimestamp(socket)?.getTime() ?? 0
      return Date.now() - Math.max(answered, sessionOf(socket).heardAt) < FRESH_MS
    })
    return here
      ? { connectedDevice: sessionOf(here).device, asleep: sessionOf(here).asleep }
      : { connectedDevice: null, asleep: false }
  }

  override async alarm(): Promise<void> {
    const now = Date.now()
    for (const socket of this.open()) {
      if (now - sessionOf(socket).openedAt >= SOCKET_LIFETIME_MS) socket.close(CLOSE.renew, 'time for a new ticket')
    }
    const wake = await this.ctx.storage.get<Wake>('wake')
    if (wake && now < wake.repeatUntil && now - wake.sentAt >= WAKE_REPEAT_MS) {
      this.sendAll({ type: 'wake', wakeId: wake.id })
      await this.ctx.storage.put<Wake>('wake', { ...wake, sentAt: now })
    }
    await this.setTimer()
  }

  /** An open wake to send along with something else, repeated for another minute from now. */
  private async repeatWake(now: number): Promise<{ wakeId?: string }> {
    const wake = await this.ctx.storage.get<Wake>('wake')
    if (!wake) return {}
    await this.ctx.storage.put<Wake>('wake', { id: wake.id, sentAt: now, repeatUntil: now + WAKE_REPEAT_FOR_MS })
    return { wakeId: wake.id }
  }

  /** The object has one alarm: for repeating a wake or ending a socket, whichever is first. */
  private async setTimer(): Promise<void> {
    const sockets = this.open()
    // With nobody to tell, an open wake waits for the next `welcome`.
    if (!sockets.length) return this.ctx.storage.deleteAlarm()
    const times = sockets.map(socket => sessionOf(socket).openedAt + SOCKET_LIFETIME_MS)
    const wake = await this.ctx.storage.get<Wake>('wake')
    if (wake && wake.sentAt + WAKE_REPEAT_MS < wake.repeatUntil) times.push(wake.sentAt + WAKE_REPEAT_MS)
    await this.ctx.storage.setAlarm(Math.min(...times))
  }

  private open(): WebSocket[] {
    return this.ctx.getWebSockets().filter(socket => socket.readyState === WebSocket.OPEN)
  }

  private closeAll(code: number, reason: string): void {
    for (const socket of this.open()) socket.close(code, reason)
  }

  private sendAll(message: ServiceMessage): void {
    for (const socket of this.open()) this.send(socket, message)
  }

  private send(socket: WebSocket, message: ServiceMessage): void {
    try {
      socket.send(JSON.stringify(message))
    } catch {
      // Closed this instant. The iPad notices and reconnects; `welcome` repeats a wake.
    }
  }
}
