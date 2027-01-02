import { CLOSE, PING, PONG, SOCKET_PROTOCOL, TICKET_PROTOCOL_PREFIX } from '../connectionProtocol'
import { MonitorApiError } from '../monitorApi'
import { inLimit } from '../inLimit'
import { isPageSeen, onPageSeen } from '../pictureWindow'

// One device's line to the connection service (services/connection): opened
// with a ticket from our server, kept open, and opened again whenever it ends.
// It knows nothing of what is said on it, so everything on this device that
// needs the service can share it: a nursery may have only one.

export { CLOSE }

/** The service calls a device gone after 45 seconds of silence. */
export const PING_MS = 20_000
export const ANSWER_LIMIT_MS = 10_000
/** When there is reason to doubt the line. */
export const CHECK_LIMIT_MS = 2_000
const FIRST_RETRY_MS = 1_000
/** Each try asks our server for a ticket, which wakes its database and counts towards the site's monthly calls. */
export const LONGEST_RETRY_MS = 15 * 60_000
/**
 * Where there is no LiveKit, nothing can be watched without this line: it is tried at least this often.
 * That mostly costs nothing, as the home's internet is what fails. When it is the service, that is
 * asked first, and our server only once it answers.
 */
export const LONGEST_HOME_RETRY_MS = 60_000
/** But our server no more often than this if it answers with an error, or the service answers and still lets nobody in, or not for long. */
export const HOME_TICKET_MS = 5 * 60_000
/** So many tickets in a row that brought no good line: perhaps the service is down. */
const DOUBTFUL_AFTER = 3
/** Open this long, a connection counts as good, and the next failure starts from the shortest wait. */
const GOOD_AFTER_MS = 30_000
/** Another page of this device took over. Taking it back at once would go on for ever; each time waits longer. */
const REPLACED_RETRY_MS = 60_000
/** Our server says this family doesn't have it (yet). */
const DISABLED_RETRY_MS = 60 * 60_000

export type Ticket = { enabled: false } | { enabled: true; url: string; ticket: string }
export type ServiceMessage = { type: string } & Record<string, unknown>

export interface ConnectionOptions {
  ticket: () => Promise<Ticket>
  /** The service's first word on every new socket. Whatever was sent before it is lost. */
  welcome: (message: ServiceMessage) => void
  message: (message: ServiceMessage) => void
  /** Someone's access to this nursery changed; a new socket follows by itself. */
  accessChanged: () => void
  /** An open line ended or stopped answering, whatever the reason. A new one follows by itself. */
  lost?: () => void
  /** Our server refuses this device. Nothing more is tried. */
  refused: () => void
  /** This device's family has no LiveKit. */
  homeOnly?: () => boolean
}

export interface Connection {
  /** False if it is not open now. */
  send(message: object): boolean
  /** Whether it is open, as far as is known. */
  open(): boolean
  /** The network may have changed: find out now whether this line still works, and don't sit out a wait. */
  check(): void
  close(): void
}

const isRefusal = (cause: unknown): boolean => cause instanceof MonitorApiError && [401, 403, 404, 410].includes(cause.status)

/** Whether the service can be reached at all. It costs our server nothing, and the answer can't be read from here. */
const answers = async (service: string): Promise<boolean> => {
  const asking = new AbortController()
  return inLimit(fetch(service, { mode: 'no-cors', cache: 'no-store', signal: asking.signal }), ANSWER_LIMIT_MS, () => asking.abort())
    .then(() => true, () => false)
}

export const createConnection = (options: ConnectionOptions): Connection => {
  let closed = false
  let socket: WebSocket | null = null
  let welcomed = false
  let failures = 0
  let replaced = 0
  /** Raised for each attempt, so an old one that finishes late changes nothing. */
  let attempt = 0
  let retry: ReturnType<typeof setTimeout> | undefined
  let retryAllowed = false
  let answer: ReturnType<typeof setTimeout> | undefined
  let good: ReturnType<typeof setTimeout> | undefined

  const again = (wait: number, mayHurry = true): void => {
    clearTimeout(retry)
    retryAllowed = mayHurry
    // Spread out, so a restarted service isn't met by everyone at once.
    if (!closed) retry = setTimeout(() => { void open() }, wait * (0.75 + Math.random() / 2))
  }
  const isHomeOnly = (): boolean => options.homeOnly?.() === true
  const backoff = (longest = isHomeOnly() ? LONGEST_HOME_RETRY_MS : LONGEST_RETRY_MS): number => Math.min(longest, FIRST_RETRY_MS * 2 ** failures++)
  /** Where the last ticket was for, when it was asked for, and how many in a row brought no good line. */
  let service = ''
  let askedAt = -Infinity
  let wasted = 0
  let wasDown = false
  const worthATicket = async (): Promise<boolean> => {
    const was = wasDown
    wasDown = !await answers(service)
    const waited = performance.now() - askedAt
    // In the end also if it can't be reached this way: something may keep only this question from it.
    return wasDown ? waited >= LONGEST_RETRY_MS : was || waited >= Math.min(HOME_TICKET_MS, FIRST_RETRY_MS * 2 ** wasted)
  }

  /** Lets go of the socket without waiting for the network to agree. */
  const drop = (): void => {
    attempt++
    clearTimeout(answer)
    clearTimeout(good)
    const dropped = socket
    const was = welcomed
    socket = null
    welcomed = false
    if (!dropped) return
    dropped.onopen = dropped.onmessage = dropped.onclose = null
    dropped.close()
    if (was && !closed) options.lost?.()
  }
  const expectAnswer = (limit = ANSWER_LIMIT_MS): void => {
    clearTimeout(answer)
    answer = setTimeout(() => {
      drop()
      // Doubted, and rightly: the next one may well work.
      if (limit === CHECK_LIMIT_MS) void open()
      else again(backoff())
    }, limit)
  }

  const ended = (code: number): void => {
    drop()
    if (code === CLOSE.accessChanged) options.accessChanged()
    if (closed) return
    if (code === CLOSE.renew || code === CLOSE.accessChanged) return again(FIRST_RETRY_MS / 4)
    if (code === CLOSE.replaced) return again(Math.min(LONGEST_RETRY_MS, REPLACED_RETRY_MS * 2 ** replaced++), false)
    again(backoff())
  }

  const heard = (data: unknown): void => {
    clearTimeout(answer)
    if (typeof data !== 'string' || data === PONG) return
    let message: ServiceMessage | null = null
    try {
      message = JSON.parse(data) as ServiceMessage | null
    } catch {
      return
    }
    if (typeof message?.type !== 'string') return
    if (message.type !== 'welcome') return options.message(message)
    welcomed = true
    good = setTimeout(() => { failures = wasted = 0 }, GOOD_AFTER_MS)
    options.welcome(message)
  }

  const open = async (): Promise<void> => {
    clearTimeout(retry)
    drop()
    const current = attempt
    try {
      if (isHomeOnly() && wasted >= DOUBTFUL_AFTER) {
        const worth = await worthATicket()
        if (closed || current !== attempt) return
        if (!worth) return again(backoff())
      }
      askedAt = performance.now()
      const ticket = await options.ticket()
      if (closed || current !== attempt) return
      if (!ticket.enabled) return again(DISABLED_RETRY_MS, false)
      wasted++
      service = new URL(ticket.url).origin.replace(/^ws/, 'http')
      const opening = socket = new WebSocket(ticket.url, [SOCKET_PROTOCOL, `${TICKET_PROTOCOL_PREFIX}${ticket.ticket}`])
      opening.onmessage = ({ data }) => heard(data)
      opening.onclose = ({ code }) => ended(code)
      expectAnswer()
    } catch (cause) {
      if (closed || current !== attempt) return
      if (isRefusal(cause)) {
        close()
        return options.refused()
      }
      again(isHomeOnly() && cause instanceof MonitorApiError ? backoff(HOME_TICKET_MS) : backoff())
    }
  }

  const ping = (limit?: number): void => {
    if (!welcomed || socket?.readyState !== 1) return
    socket.send(PING)
    expectAnswer(limit)
  }
  const pingTimer = setInterval(() => ping(), PING_MS)
  // Back from sleep, or on a network again: don't sit out the wait.
  const hurry = (): void => {
    if (socket) return ping(CHECK_LIMIT_MS)
    if (retryAllowed && failures > 0) {
      retryAllowed = false
      void open()
    }
  }
  // A line from before the network went is not worth testing.
  let wentOffline = false
  const offline = (): void => { wentOffline = true }
  const online = (): void => {
    // What the network ended says nothing about the service.
    if (wentOffline) wasted = 0
    if (wentOffline && socket) void open()
    else hurry()
    wentOffline = false
  }
  const visible = (): void => { if (isPageSeen()) hurry() }
  window.addEventListener('offline', offline)
  window.addEventListener('online', online)
  const stopSeen = onPageSeen(visible)

  const close = (): void => {
    closed = true
    clearTimeout(retry)
    clearInterval(pingTimer)
    window.removeEventListener('offline', offline)
    window.removeEventListener('online', online)
    stopSeen()
    drop()
  }

  void open()
  return {
    send: message => {
      if (!welcomed || socket?.readyState !== 1) return false
      socket.send(JSON.stringify(message))
      return true
    },
    open: () => welcomed && socket?.readyState === 1,
    check: hurry,
    close
  }
}
