import { parseJoinPayload, type JoinInvite } from './joinInvite'
import { parseNurseryClaim, parsePairingPayload } from './monitorSecurity'
import { nurseryNameIn } from './nurseryNames'

// One reader for every code RiseLight has ever shown, so that a scanner can say
// what it was shown instead of "not a code". Which part of it counts is up to
// whoever scans: an owner's phone takes `claim`, a phone without a family `invite`.

export interface RiseLightCode {
  /** A nursery device's code for joining the family of the phone that scans it. */
  claim: string | null
  /** A nursery device's code for linking the phone that scans it to its own family. */
  invite: string | null
  /** An invitation from another phone: a /join/ link, or the short code typed. */
  join: JoinInvite | null
  /** What the nursery device calls itself. */
  name: string | null
}

/**
 * Null for anything that isn't RiseLight's. A nursery's code may carry both
 * `claim` and `invite` in one link, which older phones read too, each their own
 * part. A bare secret doesn't say which it is, so it counts as both.
 */
export const readCode = (payload: string): RiseLightCode | null => {
  const code = {
    claim: parseNurseryClaim(payload), invite: parsePairingPayload(payload),
    join: parseJoinPayload(payload), name: nurseryNameIn(payload)
  }
  return code.claim || code.invite || code.join ? code : null
}

/** One link with both of a nursery device's codes: `invite` links a phone, `claim` adds the device to that phone's family. */
export const combineCodes = (inviteLink: string, claim: string): string => {
  const link = new URL(inviteLink)
  link.searchParams.set('claim', claim)
  return link.toString()
}
