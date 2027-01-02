import type { MonitorConnectionState } from '../types/monitor'
import type { OutOfReach } from './direct/homeOnly'
import type { LockedPhone } from './lockedPhone'
import type { NotificationsHere } from './nativeMonitorAudio'
import { timeAgo, type CaptureReport } from './nurseryStatus'
import type { PictureState } from './pictureEvidence'
import type { Microphone } from './soundEvidence'
import type { SoundHold } from './soundHold'

export interface RoomFacts {
  state: MonitorConnectionState
  /** Its iPad is known not to be connected. */
  off: boolean
  /** When it was last there, if it is off. */
  lastSeenAt?: string | null
  /** Why it sends no picture or sound, when it says so itself. */
  capture?: CaptureReport | null
  picture: PictureState | 'none'
  /** Sound is arriving. */
  sound: boolean
  microphone: Microphone
  /** What this phone does with it. */
  speaker: 'playing' | 'muted' | 'blocked' | 'interrupted'
  /** Sound has arrived since this view opened. */
  heardBefore: boolean
  /** Who talks to the room just now, which can't be heard meanwhile. */
  talks?: RoomTalks | null
}

export type RoomTalks = 'someone' | 'you'
/** In place of Live: nobody hears the room then. */
export const TALKS: Record<RoomTalks, string> = { someone: 'Someone’s talking', you: 'You’re talking' }

/** A phone that never got to the room, of a family that watches on the home Wi-Fi alone. */
export const OUT_OF_REACH = 'Not monitoring'
export const outOfReachWords = (why: OutOfReach, name: string): { title: string; detail: string } => ({
  full: { title: `Two phones are already watching ${name}`, detail: 'Stop one of them, then try again.' },
  notAllowed: { title: 'RiseLight can’t use your Wi-Fi', detail: 'Turn on Local Network in Settings > Apps > RiseLight, then try again.' },
  away: { title: `Can’t reach the iPad in ${name}`, detail: 'Watching works when this phone is on the same Wi-Fi. A guest network doesn’t count.' }
})[why]

export interface RoomStatus {
  label: string
  tone: 'good' | 'waiting' | 'bad'
}

/** What to say about one room, never better than what is really arriving from it. */
export const roomStatus = (facts: RoomFacts): RoomStatus => {
  if (facts.state === 'error') return { label: 'Not monitoring', tone: 'bad' }
  if (facts.state === 'away') return { label: OUT_OF_REACH, tone: 'bad' }
  if (facts.state === 'offline') return { label: 'This phone is offline', tone: 'bad' }
  if (facts.state === 'switching') return { label: 'Switching', tone: 'waiting' }
  if (facts.state === 'reconnecting') return { label: 'Reconnecting', tone: 'bad' }
  if (facts.state !== 'connected') return { label: 'Connecting', tone: 'waiting' }
  // The one thing to do about it, also about a microphone that gives nothing.
  if (facts.capture === 'ask') return { label: 'Needs someone to tap Allow', tone: 'bad' }
  if (facts.microphone === 'dead') return { label: 'Microphone is silent', tone: 'bad' }
  // It knows better than this phone can guess. Any sound still arriving is
  // shown next to this, not instead of it.
  if (facts.capture === 'blocked') return { label: 'Needs camera permission', tone: 'bad' }
  if (facts.capture === 'camera-blocked') return { label: 'Camera blocked', tone: 'bad' }
  if (facts.capture === 'camera') return { label: 'Camera failed', tone: 'bad' }
  if (facts.capture === 'failed') return { label: 'Camera or microphone failed', tone: 'bad' }
  if (facts.sound) {
    if (facts.picture === 'frozen') return { label: 'Picture frozen', tone: 'bad' }
    if (facts.picture === 'waiting') return { label: 'Waiting for picture', tone: 'waiting' }
    if (facts.picture === 'unchecked') {
      return { label: facts.microphone === 'live' ? 'Picture not checked' : 'Picture and microphone not checked', tone: 'waiting' }
    }
    if (facts.picture !== 'moving') return { label: 'Sound only, no picture', tone: 'waiting' }
    if (facts.speaker === 'interrupted') return { label: 'Sound interrupted', tone: 'bad' }
    if (facts.speaker === 'blocked') return { label: 'Picture only, no sound yet', tone: 'waiting' }
    if (facts.speaker === 'muted') return { label: facts.microphone === 'live' ? 'Muted' : 'Muted, microphone not checked', tone: 'waiting' }
    if (facts.talks) return { label: TALKS[facts.talks], tone: 'waiting' }
    return facts.microphone === 'live' ? { label: 'Live', tone: 'good' } : { label: 'Microphone not checked', tone: 'waiting' }
  }
  const seen = facts.picture === 'moving' || facts.picture === 'unchecked'
  // The list is checked every half minute, so something still arriving outranks it.
  if (facts.off && !seen) return { label: facts.lastSeenAt ? `Off · last seen ${timeAgo(facts.lastSeenAt)}` : 'Off', tone: 'bad' }
  return facts.heardBefore ? { label: 'No sound arriving', tone: 'bad' } : { label: seen ? 'Waiting for sound' : 'Waiting for the iPad', tone: 'waiting' }
}

/** The iPhone app hears that the room is loud. It says so next to whatever else is to be said, in place of a plain Live. */
export const loudLabel = (label: string, loud: boolean): string => !loud ? label : label === 'Live' ? 'Loud now' : `Loud now · ${label}`

/** What a room on screen tells the page around it. */
export interface RoomReport {
  playing: boolean
  checked: boolean
  /** A tap is needed before it can be heard. */
  blocked: boolean
  /** `blocked`, though it did play: something took the sound away. */
  hold?: SoundHold | null
  /** iPhone app: native audio isn't listening to it at all. */
  stopped: boolean
  gone: boolean
  /** iPhone app: it is loud now. */
  loud?: boolean
  /** iPhone app: what losing its sound would do with the phone locked. */
  locked?: LockedPhone
  /** iPhone app: its warnings can't reach a locked phone. */
  notificationsOff: boolean
  /** iPhone app: iOS keeps it from the home Wi-Fi, so it plays through LiveKit. */
  localNetworkOff: boolean
  /** The browser's own alarm; 'waiting' until the room's sound is here, 'blocked' until a tap, 'unable' where the browser can't ring one. Always off in the iPhone app, whose alarm is native. */
  alarm: 'off' | 'waiting' | 'ready' | 'blocked' | 'unable'
  /** Its ring is due, and only waits for a tap. */
  ringsOnTap?: boolean
  /** iPhone app: this build rings only where someone turned that on. Older ones always do. */
  ringSetting?: boolean
  /** iPhone app: whether iOS shows its notifications. */
  notifications?: NotificationsHere
}

export interface RoomHeard {
  name: string
  chosen: boolean
  /** Its sound is playing here. */
  playing: boolean
  /** And is known to come from a working microphone. */
  checked: boolean
  blocked: boolean
  hold?: SoundHold | null
}

/** One line that is only ever about sound really playing. The silent room comes first. */
export const hearingSummary = (rooms: readonly RoomHeard[]): string => {
  const chosen = rooms.filter(room => room.chosen)
  if (!chosen.length) return 'Every room is muted'
  const held = chosen.filter(room => room.blocked && room.hold)
  if (held.length && (held.length === chosen.length || held.some(room => !room.hold!.oneRoom))) return 'Sound is interrupted on this device'
  if (chosen.some(room => room.blocked && !room.hold)) return 'Sound is off until you tap'
  const names = (wanted: (room: RoomHeard) => boolean): string[] => chosen.filter(wanted).map(room => room.name)
  const missing = names(room => !room.playing && !held.includes(room))
  const heard = names(room => room.playing && room.checked)
  const unchecked = names(room => room.playing && !room.checked)
  if (missing.length === chosen.length) return `No sound from ${missing.join(' or ')} right now`
  const only = rooms.length > 1 && chosen.length === 1 ? ' only' : ''
  return [
    held.length && `Sound from ${held.map(room => room.name).join(' and ')} is interrupted`,
    missing.length && `No sound from ${missing.join(' or ')}`,
    heard.length && `Hearing ${heard.join(' and ')}${only}`,
    unchecked.length && `Playing ${unchecked.join(' and ')}${only}, but this phone can't check the microphone${unchecked.length > 1 ? 's' : ''}`
  ].filter(Boolean).join('. ')
}
