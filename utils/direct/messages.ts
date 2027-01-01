import type { CaptureKind } from '../nurseryCapture'
import type { CaptureReport } from '../nurseryStatus'
import type { TalkAnswer, TalkRequest } from '../talk/talkMessages'
import type { PhoneSays, RoomSays } from '../roomControl/messages'
import type { NurseryMessage as ToService, PhoneServiceMessage } from '../connectionProtocol'

// What a phone and a nursery iPad say to each other to set up a direct
// connection, carried by the connection service. The service names the sender
// from their ticket; nothing in a message says who it is from.
// The messages themselves are in connectionProtocol.ts.

export type { PhoneMessage, Refusal } from '../connectionProtocol'
/** Whatever an iPad says about direct streams, and not about LiveKit. */
export type NurseryMessage = Exclude<ToService, { type: 'sleep' | 'awake' }>
/** The service's own word: whether the iPad is connected to it and can stream directly. Only a hint. */
export type Presence = Extract<PhoneServiceMessage, { type: 'presence' }>

/** The other end, reached through the connection service. */
export interface Signal<Out, In> {
  /**
   * False if it can't be sent now. The service knows which phone offered each
   * session, so the iPad names only that.
   */
  send(message: Out): boolean
  /** Returns how to stop listening. */
  listen(heard: (message: In, from: string) => void): () => void
  /** Whether the line is up, so that a message would arrive now. */
  open?(): boolean
  /** The network may have changed: make sure the line still works, now. */
  check?(): void
}

/** On the direct connection itself, once a second and whenever something changes. */
export type LinkMessage =
  /** The phone is still there, whether it shows the picture, and whether so large that more detail would show. */
  | { type: 'here'; picture: boolean; detail?: boolean }
  /** A fresh grant, well before the last one ends. */
  | { type: 'grant'; grant: string }
  /** Once a second from the iPad: how loud its microphone is, before encoding. 0 is a dead one, not a quiet room. */
  | { type: 'microphone'; level: number }
  /** Once a second from the iPad where only the picture was asked for: whether it is being sent. Without it, silence would look like a broken path. */
  | { type: 'picture'; sent: boolean }
  /** Why the picture or sound is missing, as phones in the LiveKit room are told. */
  | { type: 'capture'; capture: CaptureReport }
  /** About the room's light: see utils/roomControl/messages.ts. */
  | PhoneSays
  | RoomSays
  /** The iPad ends the stream: don't wait to miss the sound. */
  | { type: 'bye' }
  /** A parent talks to the room (utils/talk). */
  | TalkRequest | TalkAnswer

export const LINK_CHANNEL = 'link'

/** What an offer asks for. The iPhone app asks for the sound and the picture apart. */
export const kindsIn = (sdp: string): CaptureKind[] => (['audio', 'video'] as const).filter(kind => sdp.includes(`m=${kind} `))

/**
 * In an iPad's answer to an offer for one of the two: it keeps both going for
 * one phone. An iPad from before that ends the one for the other, for ever, so
 * without this line the app stays on LiveKit. Also in MonitorCore's
 * DirectMessages.swift.
 */
const APART = 'a=x-riselight-apart\r\n'
export const sayApart = (sdp: string): string => sdp + APART
export const isApart = (sdp: string): boolean => sdp.includes(APART)
/** Browsers refuse lines they don't know. */
export const withoutApart = (sdp: string): string => sdp.replace(APART, '')

export const parseMessage = <T extends { type: string }>(data: unknown): T | null => {
  if (typeof data !== 'string') return null
  try {
    const message = JSON.parse(data) as T | null
    return typeof message?.type === 'string' ? message : null
  } catch {
    return null
  }
}
