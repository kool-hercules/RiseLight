import type { DeviceCredential } from '../../types/monitor'
import { createConnection, type ServiceMessage } from '../connection/socket'
import { getConnectionTicket } from '../monitorApi'
import type { NurseryMessage, PhoneMessage, Signal } from './messages'

// How the two ends find each other: messages.ts carried by the connection
// service. The service's side for phones is not built yet (it refuses them,
// and doesn't pass offers on), so whatever depends on that design is here.

export interface OpenSignal<Out, In> extends Signal<Out, In> {
  close(): void
}

export interface NurserySignalEvents {
  /** Connected to the service, the first time or again. Whatever changed meanwhile was missed. */
  welcome(): void
  /** Someone may have lost their access, this iPad included. */
  accessChanged(): void
  /** Whether this iPad is in its LiveKit room now, where a phone needs it. */
  inLiveKit(): boolean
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
  credential: DeviceCredential, _nurseryId: string, events: NurserySignalEvents
): OpenSignal<NurseryMessage, PhoneMessage> => {
  const { tell, listen } = audience<PhoneMessage>()
  // Our server calls the iPad to LiveKit for every phone that joins it, and
  // again every few seconds until the iPad says it is there.
  const answerWake = ({ wakeId }: ServiceMessage): void => {
    if (typeof wakeId === 'string' && events.inLiveKit()) connection.send({ type: 'awake', wakeId })
  }
  const connection = createConnection({
    ticket: () => getConnectionTicket(credential),
    welcome: message => {
      answerWake(message)
      events.welcome()
    },
    message: message => {
      if (message.type === 'wake') answerWake(message)
      // The service names the sender, from their ticket. Without a name it is nobody's word.
      if ((message.type === 'offer' || message.type === 'bye') && typeof message.from === 'string') tell(message, message.from)
    },
    accessChanged: events.accessChanged,
    refused: events.accessChanged
  })
  return { send: message => connection.send(message), listen, check: connection.check, close: connection.close }
}

/** A phone's line to one nursery. */
export const openPhoneSignal = (
  credential: DeviceCredential, nurseryId: string, accessChanged: () => void
): OpenSignal<PhoneMessage, NurseryMessage> => {
  const { tell, listen } = audience<NurseryMessage>()
  // The first offer is usually ready before the line is, and then goes out with it.
  const waiting = new Map<string, PhoneMessage>()
  const connection = createConnection({
    ticket: () => getConnectionTicket(credential, nurseryId),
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
    refused: () => undefined
  })
  return {
    send: message => {
      if (connection.send(message)) return true
      if (message.type === 'bye') waiting.delete(message.session)
      else waiting.set(message.type === 'offer' ? message.session : message.type, message)
      return false
    },
    listen,
    check: connection.check,
    close: connection.close
  }
}
