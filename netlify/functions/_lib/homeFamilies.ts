import { query } from './db'
import { isHomeOnly, liveKitFamilies, liveKitIsLimited } from './liveKitAccess'

// Families that watch on the home Wi-Fi alone are free, but their calls come out of the
// same monthly allowance as everybody's, and when that is used up every family's monitor
// stops. So there is a limit to how many there are: an emergency brake, not a plan. It
// only keeps a new family from linking its first phone, and its iPad from a line to the
// connection service until then. Whoever has linked one goes on as before, and approved
// families are neither counted nor stopped.

/** While HOME_FAMILIES_LIMIT is missing or not a number. */
export const USUAL_LIMIT = 10
/** One that nobody used for this long costs nothing. */
const ACTIVE_DAYS = 30

export const homeFamiliesLimit = (): number => {
  const given = process.env.HOME_FAMILIES_LIMIT?.trim() ?? ''
  return /^\d{1,6}$/.test(given) ? Number(given) : USUAL_LIMIT
}

/** An iPad and a phone, both linked or used lately. $1: the approved families, $2: ACTIVE_DAYS. */
const IS_ACTIVE = `h.deleted_at is null and h.id <> all($1::uuid[])
     and (select count(distinct d.kind) from devices d
           where d.household_id = h.id and d.revoked_at is null
             and coalesce(d.last_seen_at, d.created_at) > now() - make_interval(days => $2::int)) = 2`
const ACTIVE = `select count(*)::int from households h where ${IS_ACTIVE}`
const HAS_HAD_A_PHONE = (household: string): string =>
  `exists (select 1 from devices d where d.household_id = ${household} and d.kind = 'member')`

/**
 * Whether the first phone of a new family has to wait. Two at the same moment may both
 * get the last place, which does no harm. `invite`: its hash in
 * that column, with each key it may have been stored with (credentialKeys.ts).
 */
export const isFull = async (column: 'invite_hash' | 'short_code_hash', invite: string[]): Promise<boolean> => {
  if (!liveKitIsLimited()) return false
  const [found] = await query<{ active: number }>(
    `select (${ACTIVE}) as active from pairing_invites i
      where i.${column} = any($3::text[]) and i.household_id <> all($1::uuid[]) and i.consumed_at is null
        and not ${HAS_HAD_A_PHONE('i.household_id')}`,
    [liveKitFamilies(), ACTIVE_DAYS, invite]
  )
  return Boolean(found) && found.active >= homeFamiliesLimit()
}

/** The same for a family itself: it has never linked a phone, and can't now. */
export const hasNoPlace = async (householdId: string): Promise<boolean> => {
  if (!isHomeOnly(householdId)) return false
  const [found] = await query<{ active: number }>(
    `select (${ACTIVE}) as active where not ${HAS_HAD_A_PHONE('$3::uuid')}`, [liveKitFamilies(), ACTIVE_DAYS, householdId])
  return Boolean(found) && found.active >= homeFamiliesLimit()
}

/** What a phone, or the iPad that approves it, is told then. */
export const NO_PLACE = 'RiseLight can’t take new families right now, so this phone can’t be linked yet. The night light works as always. Please try again in a few days.'

/** With this few places left, the daily line is a warning. */
const NEARLY_FULL = 3

/** For the daily log (expire-sitters.ts), so that the owner hears before it is full: numbers only, no family. */
export const describeHomeFamilies = async (): Promise<{ text: string; warn: boolean }> => {
  // Many new ones at once is how it looks when somebody fills the places on purpose.
  const [{ active, recent }] = await query<{ active: number; recent: number }>(
    `select count(*)::int as active, (count(*) filter (where
              (select min(d.created_at) from devices d where d.household_id = h.id and d.kind = 'member') > now() - interval '7 days'))::int as recent
       from households h where ${IS_ACTIVE}`, [liveKitFamilies(), ACTIVE_DAYS])
  const limit = homeFamiliesLimit()
  const left = limit - active
  return {
    text: `Free families in the last ${ACTIVE_DAYS} days: ${active} of ${limit}, ${recent} of them new this week${left <= 0 ? '. FULL: new ones are turned away' : left <= NEARLY_FULL ? `. NEARLY FULL: ${left} left` : ''}`,
    warn: left <= NEARLY_FULL
  }
}
