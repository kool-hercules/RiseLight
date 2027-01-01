import { query } from './db'
import { liveKitFamilies, liveKitIsLimited } from './liveKitAccess'

// Families that watch on the home Wi-Fi alone are free, but their calls come out of the
// same monthly allowance as everybody's, and when that is used up every family's monitor
// stops. So there is a limit to how many there are: an emergency brake, not a plan. It
// only keeps a new family from linking its first phone. Whoever has linked one goes on
// as before, and approved families are neither counted nor stopped.

/** While HOME_FAMILIES_LIMIT is missing or not a number. */
export const USUAL_LIMIT = 10
/** One that nobody used for this long costs nothing. */
const ACTIVE_DAYS = 30

export const homeFamiliesLimit = (): number => {
  const given = process.env.HOME_FAMILIES_LIMIT?.trim() ?? ''
  return /^\d{1,6}$/.test(given) ? Number(given) : USUAL_LIMIT
}

/** An iPad and a phone, both used lately. $1: the approved families, $2: ACTIVE_DAYS. */
const ACTIVE = `
  select count(*)::int from households h
   where h.deleted_at is null and h.id <> all($1::uuid[])
     and (select count(distinct d.kind) from devices d
           where d.household_id = h.id and d.revoked_at is null and d.last_seen_at > now() - make_interval(days => $2::int)) = 2`

/**
 * Whether the first phone of a new family has to wait. Two at the same moment may both
 * get the last place, which does no harm. `invite`: the hash, in that column.
 */
export const isFull = async (column: 'invite_hash' | 'short_code_hash', invite: string): Promise<boolean> => {
  if (!liveKitIsLimited()) return false
  const [found] = await query<{ active: number }>(
    `select (${ACTIVE}) as active from pairing_invites i
      where i.${column} = $3 and i.household_id <> all($1::uuid[]) and i.consumed_at is null
        and not exists (select 1 from devices d where d.household_id = i.household_id and d.kind = 'member')`,
    [liveKitFamilies(), ACTIVE_DAYS, invite]
  )
  return Boolean(found) && found.active >= homeFamiliesLimit()
}

/** With this few places left, the daily line is a warning. */
const NEARLY_FULL = 3

/** For the daily log (expire-sitters.ts), so that the owner hears before it is full: numbers only, no family. */
export const describeHomeFamilies = async (): Promise<{ text: string; warn: boolean }> => {
  const [{ active }] = await query<{ active: number }>(`select (${ACTIVE}) as active`, [liveKitFamilies(), ACTIVE_DAYS])
  const limit = homeFamiliesLimit()
  const left = limit - active
  return {
    text: `Free families in the last ${ACTIVE_DAYS} days: ${active} of ${limit}${left <= 0 ? '. FULL: new ones are turned away' : left <= NEARLY_FULL ? `. NEARLY FULL: ${left} left` : ''}`,
    warn: left <= NEARLY_FULL
  }
}
