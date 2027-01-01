import { isUuid } from './server'

// Who may use LiveKit, which costs money for every connected minute. Every other
// family watches over the home Wi-Fi alone ("home only"): set up through the
// connection service, streamed straight from the iPad, and never a LiveKit token.
//
// The rule is in force once LIVEKIT_HOUSEHOLDS names at least one family. Missing,
// empty or without a single valid ID, everybody may use LiveKit as before, so that a
// slip in that setting can never leave a monitor dark. The families set up by hand, in
// CONNECTION_HOUSEHOLDS, may always use it: a slip in one list is then made up for
// by the other, and the lists of connection.ts go on deciding everything else for them.

const listed = (households: string | undefined): string[] => (households ?? '').toLowerCase().split(/[\s,]+/).filter(Boolean)
export const isListed = (households: string | undefined, householdId: string): boolean =>
  Boolean(households) && listed(households).includes(householdId.toLowerCase())
/** The valid IDs in such a setting. */
export const listedFamilies = (households: string | undefined): string[] => listed(households).filter(isUuid)

/** Whether only approved families may use LiveKit. */
export const liveKitIsLimited = (): boolean => listedFamilies(process.env.LIVEKIT_HOUSEHOLDS).length > 0

/**
 * `byHand`: the lists of connection.ts decide, as ever. `approved`: LiveKit, and
 * everything that saves it, without being in those lists. `homeOnly`: no LiveKit.
 */
export type Standing = 'byHand' | 'approved' | 'homeOnly'
export const standingOf = (householdId: string): Standing =>
  !liveKitIsLimited() || isListed(process.env.CONNECTION_HOUSEHOLDS, householdId) ? 'byHand'
    : isListed(process.env.LIVEKIT_HOUSEHOLDS, householdId) ? 'approved' : 'homeOnly'
export const isHomeOnly = (householdId: string): boolean => standingOf(householdId) === 'homeOnly'

/** Every family that may use LiveKit, while that is limited. */
export const liveKitFamilies = (): string[] =>
  [...new Set([process.env.LIVEKIT_HOUSEHOLDS, process.env.CONNECTION_HOUSEHOLDS].flatMap(listedFamilies))]

/** For the daily log: what the setting comes to, never whom it names. */
export const describeLiveKitRule = (): string => {
  const given = listed(process.env.LIVEKIT_HOUSEHOLDS)
  const wrong = given.length - listedFamilies(process.env.LIVEKIT_HOUSEHOLDS).length
  if (!liveKitIsLimited()) return `LiveKit is open to every family: LIVEKIT_HOUSEHOLDS ${given.length ? 'has no valid ID in it' : 'is not set'}`
  return `LiveKit is limited to ${liveKitFamilies().length} approved families${wrong ? `. LIVEKIT_HOUSEHOLDS has ${wrong} entries that are not IDs` : ''}`
}
