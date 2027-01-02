import type { DeviceCredential } from '../../types/monitor'
import { createConnection, type ServiceMessage } from '../connection/socket'
import { getConnectionTicket, type ConnectionTicket, type OpenTicket } from '../monitorApi'
import type { NurseryMessage, PhoneMessage, Presence, Signal } from './messages'

// How the two ends find each other: messages.ts carried by the connection
// service.

export interface OpenSignal<Out, In> extends Signal<Out, In> {
  close(): void
}

/** Asks for a ticket, and for a grant with it (grant.ts, `with`). */
type WithGrant = (request: (fingerprint?: string) => Promise<ConnectionTicket>) => Promise<ConnectionTicket>

export interface NurserySignalEvents {
  /**
   * The phones that may watch now, which came with a ticket: on every
   * connection, so also after someone's access changed. None where direct is
   * switched off. Undefined if our server didn't say. `talk`: whether parents may
   * still talk to the room, where it says so too.
   */
  allowed(devices: string[] | undefined, talk?: boolean): void
  /** Connected to the service, the first time or again. */
  welcome(): void
  /** Our server turned this iPad away. */
  refused(): void
  /** Whether this iPad is in its LiveKit room now, where a phone needs it. */
  inLiveKit(): boolean
  /** For an iPad that may leave LiveKit (connection/idleRest.ts): what came with a ticket to check the line with. */
  pass?(pass: string | null): void
  /** `wake`: it is called to LiveKit. Answered by itself if it is there, otherwise by arrived(). */
  heard?(news: 'checked' | 'sleep-ok' | 'wake', capture?: string): void
  /** The line ended, whatever the reason. */
  lost?(): void
  /** As in ConnectionOptions. */
  homeOnly?(): boolean
}

export interface NurserySignal extends OpenSignal<NurseryMessage, PhoneMessage> {
  /** About being in LiveKit or not. False if it can't be said now. */
  say(message: { type: 'sleep'; capture?: string } | { type: 'awake' }): boolean
  /** It is in LiveKit now: answers the call that is still open, if any. */
  arrived(): void
}

/** Tells everyone listening, whom any of them may add to or leave meanwhile. */
const audience = <In>() => {
  const listeners = new Set<(message: In, from: string) => void>()
  return {
    tell: (message: ServiceMessage, from: string): void => { for (const listener of [...listeners]) listener(message as unknown as In, from) },
    listen: (listener: (message: In, from: string) => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    }
  }
}

/** The nursery's line to its phones. */
export const openNurserySignal = (
  credential: DeviceCredential, withGrant: WithGrant, events: NurserySignalEvents
): NurserySignal => {
  const { tell, listen } = audience<PhoneMessage>()
  // Our server calls the iPad to LiveKit for every phone that joins it, and
  // again every few seconds until the iPad says it is there.
  let open: string | null = null
  const arrived = (): void => {
    if (open && events.inLiveKit() && connection.send({ type: 'awake', wakeId: open })) open = null
  }
  const answerWake = ({ wakeId }: ServiceMessage): void => {
    if (typeof wakeId !== 'string') return
    open = wakeId
    arrived()
    events.heard?.('wake')
  }
  const connection = createConnection({
    ticket: async () => {
      const ticket = await withGrant(fingerprint => getConnectionTicket(credential, undefined, fingerprint))
      events.allowed(ticket.enabled ? ticket.devices : [], ticket.enabled && ticket.devices ? ticket.talk === true : undefined)
      events.pass?.(ticket.enabled && ticket.pass || null)
      return ticket
    },
    welcome: message => {
      answerWake(message)
      events.welcome()
    },
    message: message => {
      // A check carries a call that is still open.
      if (message.type === 'wake' || message.type === 'checked') answerWake(message)
      if (message.type === 'checked') events.heard?.('checked')
      if (message.type === 'sleep-ok') events.heard?.('sleep-ok', typeof message.capture === 'string' ? message.capture : undefined)
      // The service names the sender, from their ticket. Without a name it is nobody's word.
      if ((message.type === 'offer' || message.type === 'bye') && typeof message.from === 'string') tell(message, message.from)
    },
    // The next ticket, a moment from now, says who may still watch.
    accessChanged: () => undefined,
    lost: () => events.lost?.(),
    refused: events.refused,
    homeOnly: events.homeOnly
  })
  return {
    say: message => connection.send(message), arrived,
    send: message => connection.send(message), listen,
    open: connection.open, check: connection.check, close: connection.close
  }
}

/** A phone's line to one nursery. */
export const openPhoneSignal = (
  credential: DeviceCredential, nurseryId: string, withGrant: WithGrant, accessChanged: () => void, refused: () => void,
  answered?: (ticket: OpenTicket) => void, homeOnly?: () => boolean
): OpenSignal<PhoneMessage, NurseryMessage | Presence> => {
  const { tell, listen } = audience<NurseryMessage | Presence>()
  // The first offer is usually ready before the line is, and then goes out with it.
  const waiting = new Map<string, PhoneMessage>()
  const connection = createConnection({
    ticket: async () => {
      const ticket = await withGrant(fingerprint => getConnectionTicket(credential, nurseryId, fingerprint))
      if (ticket.enabled) answered?.(ticket)
      return ticket
    },
    welcome: () => {
      for (const message of waiting.values()) connection.send(message)
      waiting.clear()
    },
    message: message => tell(message, ''),
    // What this phone may see is for the iPad and LiveKit to end. But offers
    // made until now carry a grant the service no longer takes.
    accessChanged: () => {
      for (const [key, message] of waiting) if (message.type === 'offer') waiting.delete(key)
      accessChanged()
    },
    refused,
    homeOnly
  })
  return {
    send: message => {
      if (connection.send(message)) return true
      if (message.type === 'bye') waiting.delete(message.session)
      else waiting.set(message.type === 'offer' ? message.session : message.type, message)
      return false
    },
    listen,
    open: connection.open, check: connection.check,
    close: connection.close
  }
}
