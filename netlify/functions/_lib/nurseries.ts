import { HttpError } from './http'
import { query } from './db'
import type { AuthContext } from './server'
import { NURSERY_NOT_FOUND } from '../../../types/monitor'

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
 * nursery, a removed one and one outside the member's scope all look the same.
 *
 * 404, not 403: clients take 401/403 to mean this device was removed from the
 * family and stop for good, which being refused one room is not.
 */
export const requireNursery = async (auth: AuthContext, nurseryId?: string): Promise<NurseryRecord> => {
  const wanted = nurseryId?.toLowerCase()
  const nursery = (await accessibleNurseries(auth)).find(item => wanted ? item.id === wanted : item.home)
  if (!nursery) throw new HttpError(404, NURSERY_NOT_FOUND)
  return nursery
}
