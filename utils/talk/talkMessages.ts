import { parseMessage } from '../direct/messages'

// What a phone whose parent talks to the room and the room's iPad say to each
// other: on the `link` of a direct stream, or, from the iPad only, as data in the
// LiveKit room. Either side ignores what it doesn't know, so older pages do too.

/** From the phone, on the link. In LiveKit, publishing its microphone and taking it back say the same. */
export type TalkRequest =
  /** The parent's microphone, on a connection of its own. `id` names this one press of the button. */
  | { type: 'talk-offer'; id: string; sdp: string }
  | { type: 'talk-end'; id: string }

/** 'busy': somebody else talks. 'tap': the browser plays nothing before somebody touches the iPad. */
export type TalkRefusal = 'busy' | 'tap' | 'failed'

export type TalkAnswer =
  /** Repeated: this iPad can play a parent's voice, and whether it plays somebody's now. */
  | { type: 'talk-ready'; busy: boolean }
  | { type: 'talk-answer'; id: string; sdp: string }
  | { type: 'talk-refused'; id: string; why: TalkRefusal }
  /** Every second while it lasts: whether the voice really comes out of the iPad. */
  | { type: 'talk-heard'; id: string; heard: boolean }

/** In LiveKit: the topic of the iPad's words, and its attribute, 'ready' or 'busy'. `id` is the track's there. */
export const TALK_TOPIC = 'talk'
export const TALK_ATTRIBUTE = 'talk'
export const encodeTalk = (message: TalkAnswer): Uint8Array<ArrayBuffer> => new TextEncoder().encode(JSON.stringify(message)) as Uint8Array<ArrayBuffer>
export const decodeTalk = (data: Uint8Array): TalkAnswer | null => parseMessage<TalkAnswer>(new TextDecoder().decode(data))

/** The iPad ends a talk after this long: a button that is stuck must not leave a room open, or unheard, for long. */
export const TALK_LIMIT_MS = 60_000
