import { HttpError } from './http'
import { query } from './db'
import type { AuthContext } from './server'
import { NURSERY_NOT_FOUND } from '../../../types/monitor'

export interface NurseryRecord {
  id: string
  display_name: string
  room_name: string
  /** How many nurseries this caller can watch, this one included. */
  nursery_count: number
}

/**
 * Every live nursery the caller may see, in display order: a nursery device
 * sees only its own room; a member sees what member_nursery_ids() (0002)
 * allows, which is the whole family unless they are scoped to some rooms.
 */
export const accessibleNurseries = ({ device, member }: AuthContext): Promise<NurseryRecord[]> => query<NurseryRecord>(
  `select n.id, n.display_name, n.room_name, (count(*) over ())::int as nursery_count
     from monitors n
    where n.household_id = $1 and n.removed_at is null
      and case when $2::uuid is null then n.id = $3 else n.id in (select member_nursery_ids($2)) end
    order by n.sort_order, n.created_at, n.id`,
  [device.household_id, member?.id ?? null, device.monitor_id]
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
  const wanted = (nurseryId ?? auth.device.monitor_id).toLowerCase()
  const nursery = (await accessibleNurseries(auth)).find(item => item.id === wanted)
  if (!nursery) throw new HttpError(404, NURSERY_NOT_FOUND)
  return nursery
}
