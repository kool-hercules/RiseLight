import { DurableObject } from 'cloudflare:workers'
import {
  CLOSE, FRESH_MS, GRANT_LIFETIME_MS, PING, PONG, readStatement, REFUSALS, SOCKET_PROTOCOL, TICKET_LIFETIME_MS,
  type NurseryStatus, type PhoneServiceMessage, type Refusal, type ServiceMessage, type Ticket
} from '../../../utils/connectionProtocol'
import { publicKeys, type Env } from './keys'

/** The ticket, as index.ts checked it. */
export const TICKET_HEADER = 'x-riselight-ticket'

export const SOCKET_LIFETIME_MS = 12 * 60 * 60_000
export const WAKE_REPEAT_MS = 5_000
export const WAKE_REPEAT_FOR_MS = 60_000
export const MESSAGE_LIMIT_BYTES = 32 * 1024
/** The iPad answers every phone, so it may say more. */
export const MESSAGES_PER_MINUTE = { member: 60, nursery: 240 } as const
export const CHECKS_PER_MINUTE = 10
export const PHONE_SOCKETS = 20
/** The site decides which words there are. */
const CAPTURE_LENGTH = 40
/** How many direct connections one phone socket is remembered for. */
export const SESSIONS_PER_PHONE = 8
/** With nobody connected, everything is forgotten once no ticket or grant from before can still be valid. */
export const KEEP_MS = GRANT_LIFETIME_MS + 60 * 60_000

/** Kept with the socket (2 KB at most), so it survives the object being put to sleep. */
interface Session {
  kind: Ticket['kind']
  device: string
  purpose?: string
  /** The ticket's `at`. */
  issuedAt: number
  endsAt: number
  /** It ends because a sitter's access does, not because it is old. */
  accessEnds: boolean
  heardAt: number
  /** The minute being counted against MESSAGES_PER_MINUTE. */
  countedFrom: number
  count: number
  /** An iPad out of LiveKit. */
  asleep: boolean
  /** What it said is wrong with its camera or microphone when it left. */
  capture?: string
  /** An iPad that can stream directly. */
  direct: boolean
  /** The direct connections a phone offered from this socket, newest last. */
  sessions: string[]
}

/** A phone needs the nursery in LiveKit. Open until the nursery says it is there. */
interface Wake {
  id: string
  sentAt: number
  repeatUntil: number
  /** No longer repeated. Phones have been told that the iPad doesn't answer. */
  over: boolean
}

/** Who may use this nursery, as our server last said, and when. */
interface Access {
  at: number
  devices: string[]
}

/** Phones that connected since the last list of who has access, by device ID, with their newest ticket's `at`. */
type Since = Record<string, number>

/** The minute being counted against CHECKS_PER_MINUTE, for one iPad. */
interface Checks {
  from: number
  count: number
}

type Message = { type?: unknown } & Record<string, unknown>

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const isSession = (value: unknown): value is string => typeof value === 'string' && UUID.test(value)

const sessionOf = (socket: WebSocket): Session => socket.deserializeAttachment() as Session
const change = (socket: WebSocket, changes: Partial<Session>): void => socket.serializeAttachment({ ...sessionOf(socket), ...changes })

const countingFrom = (session: Session, now: number): Session =>
  now - session.countedFrom >= 60_000 ? { ...session, countedFrom: now, count: 0 } : session

const parse = (data: string | ArrayBuffer): Message => {
  try {
    return (typeof data === 'string' ? JSON.parse(data) as Message | null : null) ?? {}
  } catch {
    return {}
  }
}

/**
 * One nursery. Holds its iPad's socket, its phones' sockets and at most one
 * open wake, and passes on what phones and iPad need to say to connect to each
 * other directly.
 *
 * The object may be put to sleep, restarted or moved between any two events,
 * so nothing is remembered in memory. Who is connected is kept with each
 * socket; the rest is in storage. Events don't interleave while storage is
 * being read or written, but they do while a signature is being checked.
 */
export class NurseryConnection extends DurableObject<Env> {
  constructor(state: DurableObjectState, env: Env) {
    super(state, env)
    state.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING, PONG))
  }

  /** Opens a device's socket. index.ts has checked the ticket. */
  override async fetch(request: Request): Promise<Response> {
    const ticket = JSON.parse(request.headers.get(TICKET_HEADER) ?? 'null') as Ticket | null
    if (!ticket) return new Response(null, { status: 400 })
    const now = Date.now()
    const until = ticket.kind === 'member' ? ticket.until ?? Infinity : Infinity
    // Refuses a ticket from before the last access change, one already used,
    // and one overtaken by a newer connection. Any of them can ask again.
    const last = ticket.kind === 'nursery' ? 'last:nursery' : `last:${ticket.device}:${ticket.purpose}`
    if (until <= now || ticket.at <= (await this.ctx.storage.get<number>(last) ?? 0) || !await this.isCurrent(ticket)) {
      return new Response(null, { status: 401 })
    }
    const same = this.open(ticket.kind).filter(socket =>
      ticket.kind === 'nursery' || (sessionOf(socket).device === ticket.device && sessionOf(socket).purpose === ticket.purpose))
    if (ticket.kind === 'member' && this.open('member').length - same.length >= PHONE_SOCKETS) return new Response(null, { status: 503 })
    await this.ctx.storage.put(last, ticket.at)
    await this.forgetOld(now)
    if (ticket.kind === 'member') await this.remember(ticket, now)

    for (const socket of same) socket.close(CLOSE.replaced, 'connected again')
    const { 0: client, 1: server } = new WebSocketPair()
    this.ctx.acceptWebSocket(server, [ticket.kind])
    server.serializeAttachment({
      kind: ticket.kind, device: ticket.device, ...(ticket.kind === 'member' && { purpose: ticket.purpose }),
      issuedAt: ticket.at, endsAt: Math.min(now + SOCKET_LIFETIME_MS, until), accessEnds: until <= now + SOCKET_LIFETIME_MS,
      heardAt: now, countedFrom: now, count: 0, asleep: false, direct: false, sessions: []
    } satisfies Session)
    if (ticket.kind === 'nursery') {
      this.toNursery({ type: 'welcome', ...await this.repeatWake(now) })
      this.tellPresence()
    } else {
      this.send(server, { type: 'welcome' })
      this.send(server, this.presence())
    }
    await this.setTimer()
    return new Response(null, { status: 101, webSocket: client, headers: { 'sec-websocket-protocol': SOCKET_PROTOCOL } })
  }

  override async webSocketMessage(socket: WebSocket, data: string | ArrayBuffer): Promise<void> {
    if (socket.readyState !== WebSocket.OPEN) return
    const size = typeof data === 'string' ? new TextEncoder().encode(data).length : data.byteLength
    if (size > MESSAGE_LIMIT_BYTES) return socket.close(CLOSE.tooLarge, 'message too large')

    const now = Date.now()
    if (this.endIfOver(socket, now)) return
    const session = countingFrom(sessionOf(socket), now)
    session.count++
    session.heardAt = now
    socket.serializeAttachment(session)
    if (session.count > MESSAGES_PER_MINUTE[session.kind]) return socket.close(CLOSE.tooManyMessages, 'too many messages')

    // What a device may not say is ignored, like a type this version doesn't
    // know: either side can be updated first.
    const message = parse(data)
    return session.kind === 'nursery' ? this.fromNursery(socket, message) : this.fromPhone(socket, message)
  }

  override webSocketClose(socket: WebSocket): void {
    // Whoever replaced it is counted; this one no longer is.
    if (sessionOf(socket).kind === 'nursery') this.tellPresence()
  }

  override webSocketError(socket: WebSocket): void {
    this.webSocketClose(socket)
  }

  /** A phone was given a LiveKit token, or asks for one. Stored before it is sent, so nothing that happens next can lose it. */
  async wake(): Promise<NurseryStatus> {
    const now = Date.now()
    const { id } = await this.ctx.storage.get<Wake>('wake') ?? { id: crypto.randomUUID() }
    // With nobody to tell, it waits for the next `welcome`.
    const over = !this.open('nursery').length
    await this.ctx.storage.put<Wake>('wake', { id, sentAt: now, repeatUntil: now + WAKE_REPEAT_FOR_MS, over })
    this.toNursery({ type: 'wake', wakeId: id })
    const status = this.status()
    if (!status.connectedDevice) this.toPhones({ type: 'nursery-unreachable' })
    await this.setTimer()
    return status
  }

  /**
   * Our server asking on this iPad's behalf whether a wake would get through.
   * Null if it asks too often, connected or not. Only that iPad hears it.
   */
  async check(device: string): Promise<NurseryStatus | null> {
    const now = Date.now()
    const name = `checks:${device}`
    const known = await this.ctx.storage.get<Checks>(name)
    const { from, count } = known && now - known.from < 60_000 ? known : { from: now, count: 0 }
    if (count >= CHECKS_PER_MINUTE) return null
    await this.forgetOld(now)
    await this.ctx.storage.put<Checks>(name, { from, count: count + 1 })
    const iPad = this.open('nursery').find(socket => sessionOf(socket).device === device)
    if (iPad) this.send(iPad, { type: 'checked', ...await this.repeatWake(now) })
    await this.setTimer()
    return this.status()
  }

  /**
   * Someone lost access: refuse every ticket and grant issued before `at`, and
   * make everyone who connected with one ask again. May arrive twice.
   */
  async accessChanged(at: number): Promise<NurseryStatus> {
    await this.ctx.storage.put('accessChangedAt', Math.max(at, await this.accessChangedAt()))
    for (const socket of this.open()) {
      if (sessionOf(socket).issuedAt <= at) socket.close(CLOSE.accessChanged, 'access changed')
    }
    await this.setTimer()
    return this.status()
  }

  /**
   * Everyone who may use this nursery, sent regularly in case `access-changed`
   * never arrived. Whoever is not on the list loses their connection, and what
   * they were given before `at` is refused. If anyone was taken off it, the iPad
   * asks for a new ticket, which tells it whose direct stream to end.
   */
  async access(at: number, devices: string[]): Promise<NurseryStatus> {
    const before = await this.ctx.storage.get<Access>('access')
    if (before && at <= before.at) return this.status()
    await this.ctx.storage.put<Access>('access', { at, devices })
    // A phone may have come and gone since the last list, and still be streaming.
    // One let in after this list was made is not missing from it: it waits for the next.
    const since = Object.entries(await this.ctx.storage.get<Since>('since') ?? {})
    const later = Object.fromEntries(since.filter(([, issuedAt]) => issuedAt > at))
    await this.ctx.storage.put<Since>('since', later)
    const known = [...before?.devices ?? [], ...since.map(([device]) => device)].filter(device => !(device in later))
    const outdated = this.open().filter(socket => sessionOf(socket).issuedAt <= at)
    const gone = outdated.filter(socket => !devices.includes(sessionOf(socket).device))
    // Without an earlier list there is no telling whom the iPad still streams to.
    const removed = gone.length > 0 || !before || known.some(device => !devices.includes(device))
    for (const socket of outdated) {
      if (gone.includes(socket) || (removed && sessionOf(socket).kind === 'nursery')) socket.close(CLOSE.accessChanged, 'access changed')
    }
    await this.setTimer()
    return this.status()
  }

  /** About the iPad alone: a phone never makes a nursery look connected. */
  status(): NurseryStatus {
    // A tablet that lost power leaves its socket open for a while, so an open
    // socket proves nothing. Having heard from it does.
    const here = this.open('nursery').find(socket => {
      const answered = this.ctx.getWebSocketAutoResponseTimestamp(socket)?.getTime() ?? 0
      return Date.now() - Math.max(answered, sessionOf(socket).heardAt) < FRESH_MS
    })
    if (!here) return { connectedDevice: null, asleep: false }
    const { device, asleep, capture } = sessionOf(here)
    return { connectedDevice: device, asleep, ...(capture && { capture }) }
  }

  override async alarm(): Promise<void> {
    const now = Date.now()
    for (const socket of this.open()) this.endIfOver(socket, now)
    const wake = await this.ctx.storage.get<Wake>('wake')
    if (wake && !wake.over && now >= wake.repeatUntil) {
      await this.ctx.storage.put<Wake>('wake', { ...wake, over: true })
      this.toPhones({ type: 'nursery-unreachable' })
    } else if (wake && !wake.over && now - wake.sentAt >= WAKE_REPEAT_MS) {
      this.toNursery({ type: 'wake', wakeId: wake.id })
      await this.ctx.storage.put<Wake>('wake', { ...wake, sentAt: now })
    }
    await this.setTimer()
  }

  private async fromNursery(socket: WebSocket, message: Message): Promise<void> {
    const { type, session, sdp, grant, reason } = message
    if (type === 'sleep') {
      const wake = await this.ctx.storage.get<Wake>('wake')
      if (wake) return this.send(socket, { type: 'wake', wakeId: wake.id })
      const capture = typeof message.capture === 'string' && message.capture.length <= CAPTURE_LENGTH ? message.capture : undefined
      change(socket, { asleep: true, capture })
      this.send(socket, { type: 'sleep-ok', ...(capture && { capture }) })
    } else if (type === 'awake') {
      change(socket, { asleep: false, capture: undefined })
      const wake = await this.ctx.storage.get<Wake>('wake')
      if (!wake || message.wakeId !== wake.id) return
      await this.ctx.storage.delete('wake')
      this.toPhones({ type: 'nursery-awake' })
      await this.setTimer()
    } else if (type === 'direct') {
      const ready = message.ready === true
      if (sessionOf(socket).direct === ready) return
      change(socket, { direct: ready })
      this.tellPresence()
    } else if (isSession(session)) {
      const phone = this.phoneOf(session)
      if (!phone) return
      if (type === 'answer' && typeof sdp === 'string' && typeof grant === 'string') this.send(phone, { type, session, sdp, grant })
      if (type === 'refused' && REFUSALS.includes(reason as Refusal)) this.send(phone, { type, session, reason: reason as Refusal })
      if (type === 'bye') {
        this.send(phone, { type, session })
        this.forget(phone, session)
      }
    }
  }

  private async fromPhone(socket: WebSocket, { type, session, sdp, grant }: Message): Promise<void> {
    if (type === 'need-livekit') {
      await this.wake()
    } else if (type === 'offer' && isSession(session) && typeof sdp === 'string' && typeof grant === 'string') {
      const allowed = await this.mayOffer(socket, session, grant)
      // Checking took a moment, in which this socket may have been closed or replaced.
      if (socket.readyState !== WebSocket.OPEN || this.endIfOver(socket, Date.now())) return
      if (!allowed) return this.send(socket, { type: 'refused', session, reason: 'grant' })
      const { device } = sessionOf(socket)
      const before = this.phoneOf(session)
      if (before) this.forget(before, session)
      change(socket, { sessions: [...sessionOf(socket).sessions, session].slice(-SESSIONS_PER_PHONE) })
      this.toNursery({ type, from: device, session, sdp, grant })
    } else if (type === 'bye' && isSession(session) && this.phoneOf(session) === socket) {
      this.toNursery({ type, from: sessionOf(socket).device, session })
      this.forget(socket, session)
    }
  }

  /** The iPad checks the grant too, and its certificate. This keeps everything else away from it. */
  private async mayOffer(socket: WebSocket, session: string, text: string): Promise<boolean> {
    const grant = await readStatement(await publicKeys(this.env), text, 'stream')
    // Last, because access may change while the signature is being checked.
    const current = grant !== null && await this.isCurrent(grant)
    const phone = this.phoneOf(session)
    const { device } = sessionOf(socket)
    return grant !== null && current && grant.kind === 'member' && grant.device === device &&
      this.env.NURSERIES.idFromName(grant.nursery).equals(this.ctx.id) &&
      (grant.session === undefined || grant.session === session) &&
      // Or this phone would be sent the other's answer.
      (!phone || sessionOf(phone).device === device)
  }

  private phoneOf(session: string): WebSocket | undefined {
    return this.open('member').find(socket => sessionOf(socket).sessions.includes(session))
  }

  private forget(phone: WebSocket, session: string): void {
    change(phone, { sessions: sessionOf(phone).sessions.filter(item => item !== session) })
  }

  /** Nothing goes to or from a socket past its end, even if the timer is late. */
  private endIfOver(socket: WebSocket, now: number): boolean {
    const { endsAt, accessEnds } = sessionOf(socket)
    if (now < endsAt) return false
    if (accessEnds) socket.close(CLOSE.accessChanged, 'access ended')
    else socket.close(CLOSE.renew, 'time for a new ticket')
    return true
  }

  private async accessChangedAt(): Promise<number> {
    return await this.ctx.storage.get<number>('accessChangedAt') ?? 0
  }

  /** For access(). Without lists, nothing is kept for longer than a stream could last. */
  private async remember({ device, at }: Ticket, now: number): Promise<void> {
    const since = Object.entries(await this.ctx.storage.get<Since>('since') ?? {}).filter(([, issuedAt]) => issuedAt + KEEP_MS > now)
    await this.ctx.storage.put<Since>('since', { ...Object.fromEntries(since), [device]: at })
  }

  /** Whether a ticket or grant is from after its device last lost access, as far as we were told. */
  private async isCurrent({ at, device }: { at: number; device: string }): Promise<boolean> {
    const access = await this.ctx.storage.get<Access>('access')
    return at > await this.accessChangedAt() && (!access || at > access.at || access.devices.includes(device))
  }

  /** A used ticket only has to be remembered until it would have expired anyway, and checks for their minute. */
  private async forgetOld(now: number): Promise<void> {
    const used = await this.ctx.storage.list<number>({ prefix: 'last:' })
    const checks = await this.ctx.storage.list<Checks>({ prefix: 'checks:' })
    const old = [
      ...[...used].filter(([, at]) => at + TICKET_LIFETIME_MS < now).map(([name]) => name),
      ...[...checks].filter(([, { from }]) => from + 60_000 <= now).map(([name]) => name)
    ]
    if (old.length) await this.ctx.storage.delete(old)
  }

  /** An open wake to send along with something else, repeated for another minute from now. */
  private async repeatWake(now: number): Promise<{ wakeId?: string }> {
    const wake = await this.ctx.storage.get<Wake>('wake')
    if (!wake) return {}
    await this.ctx.storage.put<Wake>('wake', { id: wake.id, sentAt: now, repeatUntil: now + WAKE_REPEAT_FOR_MS, over: !this.open('nursery').length })
    return { wakeId: wake.id }
  }

  /** The object has one alarm, for whichever comes first. */
  private async setTimer(): Promise<void> {
    const sockets = this.open()
    if (!sockets.length) return this.forgetInTime()
    const times = sockets.map(socket => sessionOf(socket).endsAt)
    const wake = await this.ctx.storage.get<Wake>('wake')
    if (wake && !wake.over) times.push(Math.min(wake.sentAt + WAKE_REPEAT_MS, wake.repeatUntil))
    await this.ctx.storage.setAlarm(Math.min(...times))
  }

  /** With nobody connected, for example once a nursery is removed, nothing is kept for long. */
  private async forgetInTime(): Promise<void> {
    const wake = await this.ctx.storage.get<Wake>('wake')
    const used = await this.ctx.storage.list<number>({ prefix: 'last:' })
    const checks = await this.ctx.storage.list<Checks>({ prefix: 'checks:' })
    const access = await this.ctx.storage.get<Access>('access')
    const since = await this.ctx.storage.get<Since>('since') ?? {}
    const newest = Math.max(
      ...Object.values(since),
      await this.accessChangedAt(), access?.at ?? 0, wake?.sentAt ?? 0, ...used.values(), ...[...checks.values()].map(({ from }) => from)
    )
    if (Date.now() < newest + KEEP_MS) return this.ctx.storage.setAlarm(newest + KEEP_MS)
    await this.ctx.storage.deleteAlarm()
    await this.ctx.storage.deleteAll()
  }

  private open(kind?: Ticket['kind']): WebSocket[] {
    return this.ctx.getWebSockets(kind).filter(socket => socket.readyState === WebSocket.OPEN)
  }

  private presence(): PhoneServiceMessage {
    const nursery = this.status().connectedDevice !== null
    return { type: 'presence', nursery, direct: nursery && this.open('nursery').some(socket => sessionOf(socket).direct) }
  }

  private tellPresence(): void {
    this.toPhones(this.presence())
  }

  private toNursery(message: ServiceMessage): void {
    for (const socket of this.open('nursery')) this.send(socket, message)
  }

  private toPhones(message: PhoneServiceMessage): void {
    const now = Date.now()
    for (const socket of this.open('member')) this.send(socket, message, now)
  }

  private send(socket: WebSocket, message: ServiceMessage | PhoneServiceMessage, now = Date.now()): void {
    if (this.endIfOver(socket, now)) return
    try {
      socket.send(JSON.stringify(message))
    } catch {
      // Closed this instant. The device notices and reconnects; `welcome` repeats a wake.
    }
  }
}
