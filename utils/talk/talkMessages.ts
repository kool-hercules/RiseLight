import { parseMessage } from '../direct/messages'

// What a phone whose parent talks to the room and the room's iPad say to each
// other: on the `link` of a direct stream, or, from the iPad only, as data in the
// LiveKit room. Either side ignores what it doesn't know, so older pages do too.

/** From the phone, on the link. In LiveKit, publishing its microphone and taking it back say the same. */
export type TalkRequest =
  /** The parent's microphone, on a connection of its own. `id` names this one press of the button. */
  | { type: 'talk-offer'; id: string; sdp: string }
  | { type: 'talk-end'; id: string }

/** 'busy': somebody else talks. 'pause': see RoomTalkState. 'tap': the browser plays nothing before somebody touches the iPad. */
export type TalkRefusal = 'busy' | 'pause' | 'tap' | 'failed'

/**
 * 'busy': somebody talks, and phones hear nothing of the room: what arrives says
 * nothing about it. From before the microphone is taken away until it is back.
 * 'pause': somebody has talked for as long as one may. The room is heard again, and
 * nobody can talk for a moment.
 * 'busy-alive': busy, and the iPad hears that its microphone works. Only then may
 * phones wait for the talk to end before they call the room lost. Plain 'busy' is
 * also said where that can't be told.
 */
export type RoomTalkState = 'ready' | 'busy' | 'busy-alive' | 'pause'
export const isBusy = (state: RoomTalkState | null): boolean => state === 'busy' || state === 'busy-alive'

export type TalkAnswer =
  /** This iPad can play a parent's voice, and its RoomTalkState. Repeated, and said at once when it changes. */
  | { type: 'talk-ready'; busy: boolean; alive?: true; pause?: true }
  /** It can no longer, and sends its microphone. */
  | { type: 'talk-off' }
  | { type: 'talk-answer'; id: string; sdp: string }
  | { type: 'talk-refused'; id: string; why: TalkRefusal }
  /** Every second while it lasts: whether the voice really comes out of the iPad. */
  | { type: 'talk-heard'; id: string; heard: boolean }

/** In LiveKit: the topic of the iPad's words, and its attribute, a RoomTalkState. `id` is the track's there. */
export const TALK_TOPIC = 'talk'
export const TALK_ATTRIBUTE = 'talk'
/** Goes with 'busy-alive', another one each time. LiveKit keeps an attribute for as long as it believes in the iPad, which says nothing about now. */
export const TALK_BEAT_ATTRIBUTE = 'talkBeat'
export const TALK_BEAT_MS = 5_000
export const encodeTalk = (message: TalkAnswer): Uint8Array<ArrayBuffer> => new TextEncoder().encode(JSON.stringify(message)) as Uint8Array<ArrayBuffer>
export const decodeTalk = (data: Uint8Array): TalkAnswer | null => parseMessage<TalkAnswer>(new TextDecoder().decode(data))

/** Giving the microphone back takes moments. One that takes longer is opened and sent afresh. */
export const TALK_BACK_MS = 2_000
/** The iPad ends a talk after this long: a button that is stuck must not leave a room open, or unheard, for long. */
export const TALK_LIMIT_MS = 60_000
/** And then lets the room be heard for this long before anybody talks again. */
export const TALK_PAUSE_MS = 10_000
