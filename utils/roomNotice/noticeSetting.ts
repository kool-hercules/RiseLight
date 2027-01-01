import type { Nursery } from '../../types/monitor'
import type { Staleness } from '../nurseryStatus'
import type { NoticesReport } from './noticeReport'
import type { NoticeChoice } from './noticeSign'

// What a parent's phone says of alerts from a room that no phone watches.

export const NOTICE_CHOICES: readonly { value: NoticeChoice; label: string }[] = [
  { value: 'off', label: 'Off' }, { value: 'sound', label: 'Sound' }, { value: 'sound and movement', label: 'Sound and motion' }
]

/**
 * Whether an alert would get to this phone: it shows none ('blocked'), or our
 * server doesn't have its push address yet ('unknown').
 */
export type PhoneToTell = 'ready' | 'blocked' | 'unknown' | 'checking'

export interface RoomToTellOf extends Pick<Nursery, 'id' | 'displayName' | 'online' | 'capture' | 'returning' | 'arriving'> {
  /** What this phone chose. */
  choice: NoticeChoice
  /**
   * What the iPad itself says of alerts there, as on its sign. None if its page is too
   * old for them. 'off': somebody turned them off on it, for every phone.
   */
  notices?: NoticesReport | null
  /** The last choice is on its way to our server, or didn't get there. */
  save?: 'saving' | 'failed' | null
  /** What is known of the iPad is from before the last choice. */
  starting?: boolean
}

export interface NoticeLine { tone: 'on' | 'plain' | 'problem'; text: string }
const problem = (text: string): NoticeLine => ({ tone: 'problem', text })

/** That alerts are on only if the iPad says so itself, and this phone can get them. Null where Off is all there is to say. */
export const noticeLine = ({ choice, save, online, capture, returning, arriving, notices, starting }: RoomToTellOf, phone: PhoneToTell, stale: Staleness | 'old' = false): NoticeLine | null => {
  if (save === 'saving') return { tone: 'plain', text: 'Saving…' }
  if (save === 'failed') return problem('That wasn’t saved. Try again.')
  if (notices === 'off') return choice === 'off' ? { tone: 'plain', text: 'Off on the iPad.' } : problem('Off on the iPad. Turn alerts on there to get them.')
  if (choice === 'off') return null
  if (phone === 'blocked') return problem('This phone can’t show alerts yet.')
  if (phone === 'checking') return { tone: 'plain', text: 'Checking this phone…' }
  if (phone !== 'ready') return problem('No alerts yet. This phone isn’t set up for them.')
  if (stale === 'checking') return { tone: 'plain', text: 'Checking the iPad…' }
  if (stale === 'old') return { tone: 'plain', text: 'This was a while ago. Check again to see how it is now.' }
  if (stale || online === null) return problem('Can’t check the iPad right now. Alerts may not come.')
  if (!online) return problem('No alerts. The iPad is off, or RiseLight is closed there.')
  if (starting || (!notices && (returning || arriving))) return { tone: 'plain', text: 'Alerts are starting up on the iPad…' }
  if (!notices) return problem('No alerts yet. Reload RiseLight on the iPad to update it.')
  if (notices === 'stopped') return problem('Alerts stopped. The iPad couldn’t reach RiseLight.')
  if (notices === 'full') return problem('No more alerts for now. There were too many within an hour.')
  const moves = choice === 'sound and movement'
  if (notices === 'waits' && capture !== 'ask' && capture !== 'blocked') return problem('Alerts may not come. Check the sign on the iPad.')
  const { hears, sees } = notices === 'waits' ? { hears: null, sees: null } : notices
  if (!hears && (capture === 'ask' || capture === 'blocked')) return problem('No alerts until somebody allows the microphone on the iPad.')
  if (hears === false && moves && sees === true) return problem('Motion alerts only. The iPad can’t hear the room.')
  if (hears === false || capture === 'failed') return problem('The iPad can’t hear the room right now. Alerts may not come.')
  if (hears === null) return { tone: 'plain', text: 'Alerts are starting up on the iPad…' }
  if (moves && (capture === 'ask' || capture === 'blocked')) return problem('Sound alerts only. Somebody has to allow the camera on the iPad.')
  if (moves && (sees === false || capture === 'camera' || capture === 'camera-blocked')) return problem('Sound alerts only. The iPad’s camera isn’t working.')
  // It says nothing, or that it may have to ask.
  if (!capture || ['unsure', 'ask', 'blocked'].includes(capture)) return problem('Alerts may not come. Check the sign on the iPad.')
  if (moves && sees === null) return { tone: 'plain', text: 'Alerts are starting up on the iPad…' }
  if (moves && sees === 'dark') return problem('Too dark to see motion, so sound alerts only.')
  return { tone: 'on', text: moves ? 'Alerts are on for sound and motion. The iPad’s mic and camera are on.' : 'Alerts are on for sound. The iPad’s mic is on.' }
}
