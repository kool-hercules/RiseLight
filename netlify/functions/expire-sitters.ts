import type { Config, Context } from '@netlify/functions'
import { query } from './_lib/db'
import { familyChanges } from './_lib/familyMark'
import { accessChanged, sendAccess, wakeWaiting, type Later } from './_lib/connection'
import { APPROVAL_CODE_WINDOW_SECONDS } from './_lib/invites'
import { describeHomeFamilies } from './_lib/homeFamilies'
import { describeLiveKitRule, liveKitFamilies, liveKitIsLimited } from './_lib/liveKitAccess'
import { logKeyUse } from './_lib/keyReplacement'
import { accessEnded, forgetOldNotices } from './_lib/notices'
import { before, closeRooms, connectedParticipants } from './_lib/rooms'
import { isUuid } from './_lib/server'
import { refuseWrongSettings } from './_lib/settingsGuard'
import { deviceIdFromIdentity } from '../../utils/monitorIdentity'

// Ends live views that should have ended. The API refuses a babysitter from
// the moment their window closes, and anyone else from the moment they are
// revoked, but a connection that is already open keeps going (LiveKit renews
// tokens for connected participants) until its room is closed.
//
// Every five minutes this asks LiveKit who is connected, and looks further
// when something could be wrong. It then goes by the database alone, and
// closes a room only if someone in it has lost access, or if it is no longer
// a nursery's room (closing it failed earlier, and whoever is left in it,
// perhaps the nursery itself, must move to the current one). A family can have
// several nurseries: each room is judged by who is in it, whichever nursery
// they started from, and the family's other rooms are left alone. Nothing here
// remembers earlier runs: a room that would not close is found again.
//
// Postgres is not asked on every run, because that would keep the
// scale-to-zero database awake around the clock. It is asked:
//   - whenever a participant's metadata says their window has ended;
//   - whenever phones are in a room without a nursery, which is how it looks
//     when the nursery was left behind in an old room. On every run only for
//     the first 15 minutes after a phone came: a room may be off all night;
//   - every 15 minutes while any phone is connected, for a revoked phone whose
//     room could not be closed at the time;
//   - once an hour while anyone is connected and LiveKit is only for approved
//     families, for one that was connected before that and has been renewed since;
//   - once a day regardless, to tidy up;
//   - once an hour if any family uses the connection service, to tell it who
//     may use each nursery, in case it missed a change. Not on every run, for
//     the same reason.

const EVERY_MINUTES = 5
const CHECK_PHONES_MINUTES = 15
const DAILY_SWEEP_HOUR_UTC = 9
/** Netlify ends a scheduled function after 30 seconds. */
const GO_ON_UNTIL_MS = 27_000

type Participant = Awaited<ReturnType<typeof connectedParticipants>>[number]

const metadataOf = (participant: Participant): { role?: unknown; accessExpiresAt?: unknown } => {
  try {
    return JSON.parse(participant.metadata) ?? {}
  } catch {
    return {}
  }
}

const roomsOf = (connected: Participant[]): { withPhones: Set<string>; waiting: string[] } => {
  const withNursery = new Set<string>()
  const withPhones = new Set<string>()
  for (const participant of connected) (metadataOf(participant).role === 'monitor' ? withNursery : withPhones).add(participant.room)
  return { withPhones, waiting: [...withPhones].filter(room => !withNursery.has(room)) }
}

const needsChecking = (connected: Participant[], now: Date): boolean => {
  if (connected.some(participant => {
    const { accessExpiresAt } = metadataOf(participant)
    return typeof accessExpiresAt === 'string' && Date.parse(accessExpiresAt) <= now.getTime()
  })) return true
  if (connected.length && liveKitIsLimited() && isHourly(now)) return true
  const { withPhones, waiting } = roomsOf(connected)
  if (connected.some(({ room, joinedAt }) => waiting.includes(room) && !(now.getTime() - joinedAt >= CHECK_PHONES_MINUTES * 60_000))) return true
  return withPhones.size > 0 && now.getUTCMinutes() % CHECK_PHONES_MINUTES < EVERY_MINUTES
}

// What retire_family_member() does, except that it leaves the rooms alone:
// expire_sitters() gives every nursery an expired sitter could watch a new
// room, which would drop everyone although the sitter isn't even connected.
// Households are locked first, as every family function does.
const RETIRE_EXPIRED = `
  with families as materialized (
    select h.id from households h
     where exists (select 1 from members m where m.household_id = h.id and m.access_expires_at <= now() and m.removed_at is null)
     order by h.id for update
  ), expired as materialized (
    select m.id, m.household_id from members m
     where m.household_id in (select id from families) and m.access_expires_at <= now() and m.removed_at is null
       for update
  ), removed as (
    update members m set removed_at = now() from expired e where m.id = e.id
  ), revoked as (
    update devices d set revoked_at = now() from expired e where d.member_id = e.id and d.revoked_at is null
  ), rejected as (
    update pairing_requests r set status = 'rejected', decided_at = now()
      from pairing_invites i, expired e
     where i.id = r.invite_id and r.status = 'pending' and e.id in (i.created_by_member_id, i.target_member_id)
  ), cancelled as (
    update pairing_invites i set revoked_at = now() from expired e
     where e.id in (i.created_by_member_id, i.target_member_id)
       and i.consumed_at is null and i.revoked_at is null and i.expires_at > now()
  ), logged as (
    insert into family_events (household_id, kind, subject_member_id, detail)
    select household_id, 'sitter_expired', id, '{}' from expired
  )
  select count(*)::int as expired, array(select distinct household_id from expired) as families from expired`

// Rooms to close, among those with someone in them: rooms that are no longer a
// nursery's, rooms of a family that may not use LiveKit ($3 is every family that
// may, or null for all), and rooms holding someone who may not be in that one. Devices this database
// doesn't know are ignored: they belong to another environment.
const WRONG_ROOMS = `
  select distinct seen.room, n.id as nursery_id, n.household_id
    from unnest($1::text[], $2::uuid[]) as seen(room, device_id)
    join devices d on d.id = seen.device_id
    left join monitors n on n.room_name = seen.room and n.household_id = d.household_id and n.removed_at is null
   where n.id is null
      or not coalesce(n.household_id = any($3::uuid[]), $3::uuid[] is null)
      or d.revoked_at is not null
      or not exists (select 1 from households h where h.id = d.household_id and h.deleted_at is null)
      or (d.kind = 'nursery' and n.id <> d.monitor_id)
      or (d.kind = 'member' and not exists (
        select 1 from members m
         where m.id = d.member_id and m.removed_at is null and (m.access_expires_at is null or m.access_expires_at > now())
           and n.id in (select member_nursery_ids(m.id))
      ))`

// Only nurseries still in the room this run saw. An overlapping run (or a
// parent revoking someone) may have given one a new room already, and another
// would strand whoever has joined it. "for update" waits for a change in
// progress, then checks the room name again. Households first, as every family
// function does: removing a person locks the same rooms, in no set order.
const ROTATE_IF_CURRENT = `
  with seen as (
    select * from unnest($1::uuid[], $2::text[]) as seen(nursery_id, room)
  ), families as materialized (
    select h.id from households h
     where h.id in (select n.household_id from monitors n join seen on seen.nursery_id = n.id)
     order by h.id for update
  ), current as materialized (
    select n.id from monitors n
      join families on families.id = n.household_id
      join seen on seen.nursery_id = n.id and seen.room = n.room_name
     order by n.id for update of n
  )
  select rotate_nursery_rooms(array(select id from current))`

const isHourly = (now: Date): boolean => now.getUTCMinutes() < EVERY_MINUTES
const isDaily = (now: Date): boolean => now.getUTCHours() === DAILY_SWEEP_HOUR_UTC && now.getUTCMinutes() < EVERY_MINUTES

const logged = (what: string, work: Promise<unknown>): Promise<unknown> => work.catch(error => {
  console.error(`${what} failed`, error instanceof Error ? error.message : 'Unknown error')
})

export const expireSitters = async (now = new Date()): Promise<{ expired: number; closed: number }> => {
  const daily = isDaily(now)
  const startedAt = Date.now()
  /** What others go on with after their response; here it is waited for, as long as there is time. */
  const goingOn: Promise<unknown>[] = []
  const later: Later = { waitUntil: work => { goingOn.push(work) } }
  let connected: Participant[] = []
  try {
    connected = await connectedParticipants()
  } catch (error) {
    // The daily run still ends the access itself; the rooms wait for the next run.
    if (!daily) throw error
    console.error('Reading live rooms failed', error instanceof Error ? error.message : 'Unknown error')
  }
  if (!daily && !needsChecking(connected, now)) return { expired: 0, closed: 0 }

  const [{ expired, families }] = await query<{ expired: number; families: string[] }>(RETIRE_EXPIRED)
  // Beside the rest, which may take all the time there is. Not before or beside the above: both may
  // delete the same rows, and ending access must neither wait for this nor fail with it.
  const tidied = daily ? logged('Forgetting old notices', forgetOldNotices()) : undefined
  try {
    return { expired, closed: await closeWrongRooms(connected, later) }
  } finally {
    // Only now: ending live views comes first, and LiveKit may take its time here too.
    await before(startedAt + GO_ON_UNTIL_MS, Promise.all(families.map(family => accessEnded(family))).then(() => Promise.all(goingOn))).catch(() => undefined)
    await tidied
  }
}

/** How many it closed. Fails if one may still be open. */
const closeWrongRooms = async (connected: Participant[], later: Later): Promise<number> => {
  const phones = connected
    .map(({ room, identity }) => ({ room, deviceId: deviceIdFromIdentity(identity) }))
    .filter(({ deviceId }) => isUuid(deviceId))
  if (!phones.length) return 0
  const wrong = await query<{ room: string; nursery_id: string | null; household_id: string | null }>(
    WRONG_ROOMS,
    [phones.map(({ room }) => room), phones.map(({ deviceId }) => deviceId), liveKitIsLimited() ? liveKitFamilies() : null]
  )
  const closing = new Set(wrong.map(({ room }) => room))
  // Someone without access is in a nursery's current room: give it a new one
  // first, or the token LiveKit last renewed for them would let them back in.
  const current = wrong.filter(({ nursery_id }) => nursery_id)
  if (current.length) await Promise.all([
    query(ROTATE_IF_CURRENT, [current.map(({ nursery_id }) => nursery_id), current.map(({ room }) => room)]),
    // Beside it, as there is no time to spare: either way a pass from before no longer counts.
    ...[...new Set(current.map(({ household_id }) => household_id!))].map(id => familyChanges(id, later))
  ])
  // Their connections to the connection service end too. That is not checked:
  // sendAccess() repeats it.
  const [closed] = await Promise.all([
    closeRooms(closing),
    ...current.map(({ nursery_id, household_id }) => accessChanged({ households: [household_id!], nurseries: [nursery_id!] })),
    // An iPad that left LiveKit is called when a phone joins. If phones are
    // still without it, that call may never have arrived.
    wakeWaiting(roomsOf(connected).waiting.filter(room => !closing.has(room))).catch(error => {
      console.error('Waking nurseries failed', error instanceof Error ? error.message : 'Unknown error')
    })
  ])
  if (!closed) throw new Error('A room that should be closed is still open; trying again next run')
  return closing.size
}

/** No part waits for another, or fails with it. */
export const runScheduled = async (now = new Date()): Promise<void> => {
  await Promise.all([
    logged('Expiring sitters', expireSitters(now)),
    // So that a setting that is wrong, or went missing, is noticed: within the hour if it is wrong.
    isHourly(now) ? logged('Checking who may use LiveKit', describeLiveKitRule().then(({ text, warn }) => {
      if (warn) console.error(text)
      else if (isDaily(now)) console.log(text)
    })) : undefined,
    isDaily(now) && liveKitIsLimited() ? logged('Counting families', describeHomeFamilies().then(({ text, warn }) => warn ? console.warn(text) : console.log(text))) : undefined,
    isHourly(now) ? logged('Telling the connection service who has access', sendAccess()) : undefined,
    // Sign-ins nobody finished, with the user ID some of them hold.
    isDaily(now) ? logged('Clearing old sign-ins', query('delete from account_sign_ins where expires_at <= now()')) : undefined,
    // Only while the key behind the devices' links is being replaced (docs/KEYS.md).
    isDaily(now) ? logged('Counting devices by key', logKeyUse()) : undefined,
    // Counts for the limits, many by internet address. Only the tries at a
    // request's six-digit code count for longer; those name no address.
    isDaily(now)
      ? logged('Clearing old counts', query(
        `delete from api_rate_limits
          where window_started_at < now() - case when key like 'approve-code:%' then make_interval(secs => $1) else interval '1 day' end`,
        [APPROVAL_CODE_WINDOW_SECONDS]))
      : undefined
  ])
}

export default async (_request: Request, context: Context): Promise<void> => {
  // Before LiveKit is asked, which comes before the database here.
  refuseWrongSettings(context?.deploy)
  await runScheduled()
}

export const config: Config = { schedule: '*/5 * * * *' }
