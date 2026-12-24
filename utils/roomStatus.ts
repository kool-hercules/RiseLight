import type { MonitorConnectionState } from '../types/monitor'

export interface RoomFacts {
  state: MonitorConnectionState
  /** Its iPad is known not to be connected. */
  off: boolean
  picture: boolean
  /** Sound from a live microphone is arriving. */
  sound: boolean
  microphoneDead: boolean
  /** Sound has arrived since this view opened. */
  heardBefore: boolean
}

export interface RoomStatus {
  label: string
  tone: 'good' | 'waiting' | 'bad'
}

/** What to say about one room, never better than what is really arriving from it. */
export const roomStatus = (facts: RoomFacts): RoomStatus => {
  if (facts.state === 'error') return { label: 'Not monitoring', tone: 'bad' }
  if (facts.state === 'offline') return { label: 'This phone is offline', tone: 'bad' }
  if (facts.state === 'reconnecting') return { label: 'Reconnecting', tone: 'bad' }
  if (facts.state !== 'connected') return { label: 'Connecting', tone: 'waiting' }
  if (facts.microphoneDead) return { label: 'Microphone is silent', tone: 'bad' }
  if (facts.sound) return facts.picture ? { label: 'Live', tone: 'good' } : { label: 'Sound only, no picture', tone: 'waiting' }
  // The list is checked every half minute, so something still arriving outranks it.
  if (facts.off && !facts.picture) return { label: 'Off', tone: 'bad' }
  return facts.heardBefore ? { label: 'No sound arriving', tone: 'bad' } : { label: facts.picture ? 'Waiting for sound' : 'Waiting for the iPad', tone: 'waiting' }
}

export type SoundChoice = 'both' | string

export const isChosen = (choice: SoundChoice, roomId: string): boolean => choice === 'both' || choice === roomId

/** One line that is only ever about sound really playing. */
export const hearingSummary = (rooms: readonly { name: string; chosen: boolean; hearing: boolean; blocked: boolean }[]): string => {
  const chosen = rooms.filter(room => room.chosen)
  if (chosen.some(room => room.blocked)) return 'Sound is off until you tap'
  const heard = chosen.filter(room => room.hearing).map(room => room.name)
  const missing = chosen.filter(room => !room.hearing).map(room => room.name)
  if (!heard.length) return `No sound from ${missing.join(' or ')} right now`
  return missing.length ? `Hearing ${heard.join(' and ')}. No sound from ${missing.join(' or ')}` :
    `Hearing ${heard.join(' and ')}${rooms.length > 1 && heard.length === 1 ? ' only' : ''}`
}
