// What a phone and a nursery iPad say to each other to set up a direct
// connection, carried by the connection service. The service names the sender
// from their ticket; nothing in a message says who it is from.

export type PhoneMessage =
  /** Repeated until answered. `grant` is our server's word that this phone may watch (grant.ts). */
  | { type: 'offer'; session: string; sdp: string; grant: string }
  | { type: 'bye'; session: string }
  /** Direct has stopped: the iPad is needed in LiveKit. */
  | { type: 'need-livekit' }

export type NurseryMessage =
  /** One per session, repeated if the offer is. `grant` vouches for the iPad's certificate. */
  | { type: 'answer'; session: string; sdp: string; grant: string }
  | { type: 'refused'; session: string; reason: Refusal }
  | { type: 'bye'; session: string }
  /** Whether this iPad can stream directly now. Said on connecting and at each change. */
  | { type: 'direct'; ready: boolean }

/** The service's own word: whether the iPad is connected to it and can stream directly. Only a hint. */
export interface Presence { type: 'presence'; nursery: boolean; direct: boolean }

/** `grant`: not allowed. `full`: enough phones already. `off`: monitoring is off. `camera`: it would not open. */
export type Refusal = 'grant' | 'full' | 'off' | 'camera'

/** The other end, reached through the connection service. */
export interface Signal<Out, In> {
  /**
   * False if it can't be sent now. The service knows which phone offered each
   * session, so the iPad names only that.
   */
  send(message: Out): boolean
  /** Returns how to stop listening. */
  listen(heard: (message: In, from: string) => void): () => void
  /** The network may have changed: make sure the line still works, now. */
  check?(): void
}

/** On the direct connection itself, once a second and whenever something changes. */
export type LinkMessage =
  /** The phone is still there, and whether it shows the picture. */
  | { type: 'here'; picture: boolean }
  /** A fresh grant, well before the last one ends. */
  | { type: 'grant'; grant: string }
  /** The iPad ends the stream: don't wait to miss the sound. */
  | { type: 'bye' }

export const LINK_CHANNEL = 'link'

export const parseMessage = <T extends { type: string }>(data: unknown): T | null => {
  if (typeof data !== 'string') return null
  try {
    const message = JSON.parse(data) as T | null
    return typeof message?.type === 'string' ? message : null
  } catch {
    return null
  }
}
