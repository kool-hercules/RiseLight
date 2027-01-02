import { query } from './db'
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

/**
 * For the log: what the settings come to, in numbers, never whom they name. `warn`: one of
 * them is wrong. An ID that is no family of ours looks right otherwise, and the family it
 * was meant for has no LiveKit.
 */
export const describeLiveKitRule = async (): Promise<{ text: string; warn: boolean }> => {
  const given = listed(process.env.LIVEKIT_HOUSEHOLDS)
  const wrong = given.length - listedFamilies(process.env.LIVEKIT_HOUSEHOLDS).length
  if (!liveKitIsLimited()) return { text: `LiveKit is open to every family: LIVEKIT_HOUSEHOLDS ${given.length ? 'has no valid ID in it' : 'is not set'}`, warn: given.length > 0 }
  const ids = liveKitFamilies()
  const [{ real }] = await query<{ real: number }>('select count(*)::int as real from households where id = any($1::uuid[]) and deleted_at is null', [ids])
  const unknown = ids.length - real
  return {
    text: `LiveKit is limited to ${real} approved families${unknown ? `. WRONG ID: ${unknown} of the ${ids.length} listed in LIVEKIT_HOUSEHOLDS and CONNECTION_HOUSEHOLDS are no family here` : ''}${wrong ? `. WRONG ENTRY: ${wrong} in LIVEKIT_HOUSEHOLDS are not IDs` : ''}`,
    warn: unknown > 0 || wrong > 0
  }
}
