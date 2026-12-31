import type { MonitorConnectionState } from '../../types/monitor'

// What the nursery iPad says on its own screen while phones want to be told of sound
// or movement here. Whoever is in the room must be able to read what is on.

/** What the phones of this room want between them. */
export type NoticeChoice = 'off' | 'sound' | 'sound and movement'

export interface NoticesHere {
  choice: NoticeChoice
  /** Null until it is known: it hasn't begun, or only just. */
  hears: boolean | null
  /** 'dark': the camera works, but there is too little light. */
  sees: boolean | 'dark' | null
  /** What this feature keeps on now. */
  microphone: boolean
  camera: boolean
  /** Neither may be opened yet: somebody here could be asked for permission. */
  waits: boolean
  /** This one gives nothing because somebody here has to allow it first. */
  needsTap?: 'microphone' | 'camera' | null
}

/** Whether our server could be told. 'error': in the room, but the camera or microphone won't open. */
export const reachesServer = (state: MonitorConnectionState): boolean => ['connected', 'asleep', 'error'].includes(state)

/** Why it gives nothing: 'failed' without sound, 'camera' without only the picture, 'ask' where a tap would help. */
export const noticeTrouble = ({ choice, hears, sees, needsTap }: NoticesHere): 'failed' | 'camera' | 'ask' | null =>
  choice === 'off' ? null : hears === false && needsTap !== 'microphone' ? 'failed' : needsTap ? 'ask' : sees === false ? 'camera' : null

export const noticeSign = ({ choice, hears, sees, microphone, camera, waits }: NoticesHere, reaches: boolean, watched = false): string | null => {
  if (choice === 'off') return null
  const on = microphone && camera ? ' The microphone and camera are on.' : microphone ? ' The microphone is on.' : camera ? ' The camera is on.' : ''
  if (waits) return `Phones aren’t told of ${choice} until this screen says Ready.`
  const moves = choice === 'sound and movement'
  if (!reaches) return `Phones can’t be told of ${choice} without internet.${on}`
  if (hears === false && (!moves || !sees || sees === 'dark')) return `Not working: phones aren’t told of ${choice}.${on}`
  // Nobody is told meanwhile, also where the parent has no picture or sound yet.
  if (watched) return `Somebody is watching, so phones aren’t told.${on}`
  if (hears === false) return `Can’t hear: phones are told of movement only.${on}`
  if (hears === null || (moves && sees === null)) return `Starting to look out for ${choice}.${on}`
  if (moves && sees === 'dark') return `Too dark to see movement: phones are told of sound only.${on}`
  if (moves && !sees) return `Can’t see: phones are told of sound only.${on}`
  return `Phones are told of ${choice}.${on}`
}
