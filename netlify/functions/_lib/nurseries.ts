import { HttpError } from './http'
import { query } from './db'
import type { AuthContext } from './server'
import { NURSERY_NOT_FOUND, NURSERY_REMOVED } from '../../../types/monitor'

export interface NurseryRecord {
  id: string
  display_name: string
  room_name: string
  /** The device's home nursery. */
  home: boolean
  /** How many nurseries this caller can watch, this one included. */
  nursery_count: number
}

/**
 * Every live nursery the caller may see, in display order: a nursery device
 * sees only its own room; a member sees what member_nursery_ids() (0002)
 * allows, which is the whole family unless they are scoped to some rooms.
 *
 * Access is checked again here, in the same statement that reads the room
 * names, and nothing but the device's ID is taken from authenticate(). Losing
 * access gives a room a new name, so a device revoked or replaced since then
 * gets no rooms, never the new name.
 */
export const accessibleNurseries = ({ device }: AuthContext): Promise<NurseryRecord[]> => query<NurseryRecord>(
  `select n.id, n.display_name, n.room_name, n.id = d.monitor_id as home, (count(*) over ())::int as nursery_count
     from devices d
     join households h on h.id = d.household_id and h.deleted_at is null
     left join members m on m.id = d.member_id
     join monitors n on n.household_id = d.household_id and n.removed_at is null
    where d.id = $1 and d.revoked_at is null
      and case d.kind
        when 'nursery' then n.id = d.monitor_id
        else m.removed_at is null and (m.access_expires_at is null or m.access_expires_at > now())
             and n.id in (select member_nursery_ids(m.id))
      end
    order by n.sort_order, n.created_at, n.id`,
  [device.id]
)

/**
 * The nursery this caller asked for, or their home nursery when they named
 * none (every client from before nurseries could be chosen). Another family's
 * nursery and one outside the member's scope look the same. One they could
 * watch until it was removed is reported as removed.
 *
 * 404 and 410, not 403: clients take 401/403 to mean this device was removed
 * from the family and stop for good, which being refused one room is not.
 */
export const requireNursery = async (auth: AuthContext, nurseryId?: string): Promise<NurseryRecord> => {
  const wanted = nurseryId?.toLowerCase()
  const nurseries = await accessibleNurseries(auth)
  const nursery = nurseries.find(item => wanted ? item.id === wanted : item.home)
  if (nursery) return nursery
  const [removed] = await query<{ display_name: string }>(
    `select n.display_name
       from devices d
       join monitors n on n.household_id = d.household_id and n.id = coalesce($2::uuid, d.monitor_id) and n.removed_at is not null
      where d.id = $1 and d.kind = 'member'
        and (
          not exists (select 1 from member_nurseries s where s.member_id = d.member_id)
          or exists (select 1 from member_nurseries s where s.member_id = d.member_id and s.monitor_id = n.id)
        )`,
    [auth.device.id, wanted ?? null]
  )
  if (!removed) throw new HttpError(404, NURSERY_NOT_FOUND)
  // Clients that know `reason` offer the rooms that are left. Builds from
  // before rooms could be chosen print the message, keep retrying (which
  // changes nothing) and, on a locked iPhone, sound their alarm.
  throw new HttpError(
    410,
    `${NURSERY_REMOVED}, so this device is not monitoring. ${nurseries.length
      ? 'Update RiseLight, or reload its page, to choose another nursery.'
      : 'Ask the family for a new invitation.'}`,
    { reason: 'nursery_removed', nurseryName: removed.display_name }
  )
}
