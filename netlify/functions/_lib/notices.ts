import type { NoticeChoice } from '../../../utils/roomNotice/noticeSign'
import { isListed } from './connection'

// Which nursery iPads tell phones of sound and movement. Off unless the family is
// listed in NOTICE_HOUSEHOLDS.

interface NurseryDevice { kind: string; household_id: string; id: string }

/** What this room's phones want between them. Nobody can choose anything yet: that needs a place in the database. */
const chosenFor = async (_device: NurseryDevice): Promise<NoticeChoice> => 'off'

/**
 * What an iPad is asked to listen and look for, or null for nothing. Never for a page
 * that doesn't say it can report trouble: it would listen, but phones would read
 * Ready for a room that can't be heard.
 */
export const noticesFor = async (
  device: NurseryDevice, reportsTrouble: boolean, chosen = chosenFor
): Promise<Exclude<NoticeChoice, 'off'> | null> => {
  if (device.kind !== 'nursery' || !reportsTrouble || !isListed(process.env.NOTICE_HOUSEHOLDS, device.household_id)) return null
  const choice = await chosen(device)
  return choice === 'off' ? null : choice
}
