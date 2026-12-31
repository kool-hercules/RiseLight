import type { Nursery } from '../../types/monitor'
import type { Staleness } from '../nurseryStatus'
import type { NoticeChoice } from './noticeSign'

// What a parent's phone says of alerts from a room that no phone watches.

export const NOTICE_CHOICES: readonly { value: NoticeChoice; label: string }[] = [
  { value: 'off', label: 'Off' }, { value: 'sound', label: 'Sound' }, { value: 'sound and movement', label: 'Sound and motion' }
]

export interface RoomToTellOf extends Pick<Nursery, 'id' | 'displayName' | 'online' | 'capture'> {
  /** What this phone chose. */
  choice: NoticeChoice
  /** Somebody turned alerts off on the iPad itself, for every phone. */
  offOnIPad?: boolean
  /** The last choice is on its way to our server, or didn't get there. */
  save?: 'saving' | 'failed' | null
}

export interface NoticeLine { tone: 'on' | 'plain' | 'problem'; text: string }
const problem = (text: string): NoticeLine => ({ tone: 'problem', text })

/** Never that alerts are on unless everything known says that they work. Null where Off is all there is to say. */
export const noticeLine = ({ choice, offOnIPad, save, online, capture }: RoomToTellOf, allowed: boolean, stale: Staleness = false): NoticeLine | null => {
  if (save === 'saving') return { tone: 'plain', text: 'Saving…' }
  if (save === 'failed') return problem('That wasn’t saved. Try again.')
  if (offOnIPad) return choice === 'off' ? { tone: 'plain', text: 'Off on the iPad.' } : problem('Off on the iPad. Turn alerts on there to get them.')
  if (choice === 'off') return null
  if (!allowed) return problem('This phone can’t show alerts yet.')
  if (stale === 'checking') return { tone: 'plain', text: 'Checking the iPad…' }
  if (stale || online === null) return problem('Can’t check the iPad right now. Alerts may not come.')
  if (!online) return problem('No alerts. The iPad is off, or RiseLight is closed there.')
  const moves = choice === 'sound and movement'
  if (capture === 'failed') return problem('The iPad can’t hear the room right now. Alerts may not come.')
  if (capture === 'ask' || capture === 'blocked') return problem('No alerts until somebody allows the microphone on the iPad.')
  if (moves && (capture === 'camera' || capture === 'camera-blocked')) return problem('Sound alerts only. The iPad’s camera isn’t working.')
  // It says nothing, or that it may have to ask.
  if (!capture || capture === 'unsure') return problem('Alerts may not come. Check the sign on the iPad.')
  return { tone: 'on', text: moves ? 'Alerts are on for sound and motion. The iPad’s mic and camera are on.' : 'Alerts are on for sound. The iPad’s mic is on.' }
}
