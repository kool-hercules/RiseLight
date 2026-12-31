import { isListed } from './connection'
import { can } from './permissions'
import type { AuthContext } from './server'

/**
 * Whether this device takes part in talking to the room from a phone: a phone
 * whose person may talk, or the iPad that plays it. Off for every family that
 * isn't listed in TALK_HOUSEHOLDS.
 */
export const talkIsOn = ({ device, actor }: Pick<AuthContext, 'device' | 'actor'>): boolean =>
  isListed(process.env.TALK_HOUSEHOLDS, device.household_id) && (device.kind === 'nursery' || can(actor, 'media.talk'))
