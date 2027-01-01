import type { MonitorConnectionState } from '../../types/monitor'

// What the nursery iPad says on its own screen while phones want to be told of sound
// or movement here. Whoever is in the room must be able to read what is on.

/** What the phones of this room want between them. */
export type NoticeChoice = 'off' | 'sound' | 'sound and movement'

export interface NoticesHere {
  choice: NoticeChoice
  /** Phones want to be told, but somebody turned it off here, or whether they did can't be read. `choice` is 'off' then. */
  offHere?: boolean | 'unread'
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
  /** Our server hasn't said for too long what phones want. `choice` is 'off' then. */
  stopped?: boolean
  /** Our server passes on no more for now. */
  full?: boolean
}

/** Whether our server could be told. 'error': in the room, but the camera or microphone won't open. */
export const reachesServer = (state: MonitorConnectionState): boolean => ['connected', 'asleep', 'error'].includes(state)

/** Why it gives nothing: 'failed' without sound, 'both' without the picture either, 'camera' without only the picture, 'ask' where a tap would help. */
export const noticeTrouble = ({ choice, hears, sees, needsTap }: NoticesHere): 'failed' | 'both' | 'camera' | 'ask' | null =>
  choice === 'off' ? null
    : hears === false && needsTap !== 'microphone' ? choice === 'sound and movement' && sees === false ? 'both' : 'failed'
      : needsTap ? 'ask' : sees === false ? 'camera' : null

/** `aboutDevice`: the title above it is not about the connection but about the camera, the microphone or the phones, so "it" would be that. */
export const noticeSign = ({ choice, offHere, hears, sees, microphone, camera, waits, stopped, full }: NoticesHere, reaches: boolean, watched = false, aboutDevice = false): string | null => {
  if (offHere === 'unread') return 'Alerts are off. What was saved here can’t be read.'
  if (offHere) return 'Alerts are turned off here.'
  if (stopped) return 'Alerts stopped. This iPad couldn’t reach RiseLight.'
  if (choice === 'off') return null
  const on = microphone && camera ? ' Mic and camera are on.' : microphone ? ' Mic is on.' : camera ? ' Camera is on.' : ''
  if (waits) return `No alerts until this says Ready.${on}`
  const moves = choice === 'sound and movement'
  if (!reaches) return `${aboutDevice ? 'No alerts without a connection.' : 'No alerts until it’s back.'}${on}`
  if (hears === false && !moves) return `No sound alerts right now.${on}`
  if (hears === false && (!sees || sees === 'dark')) return `No alerts right now.${on}`
  // Nobody is told meanwhile, also where the parent has no picture or sound yet.
  if (watched) return `Alerts are paused while someone’s watching.${on}`
  if (full && hears) return `No more alerts for now. There were too many.${on}`
  if (hears === false) return `Motion alerts only.${on}`
  if (hears === null || (moves && sees === null)) return `Alerts are starting up.${on}`
  if (moves && sees === 'dark') return `Too dark to see motion, so sound alerts only.${on}`
  if (moves && !sees) return `Sound alerts only.${on}`
  return `Alerts are on for ${moves ? 'sound and motion' : 'sound'}.${on}`
}
