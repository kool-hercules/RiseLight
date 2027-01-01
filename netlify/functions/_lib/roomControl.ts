import { isListed } from './connection'
import { query } from './db'
import { can, MEMBER_ROLES } from './permissions'

// Who may change a room's light from a phone. Off unless the family is
// listed in CONTROL_HOUSEHOLDS.

export const controlIsOn = (householdId: string): boolean => isListed(process.env.CONTROL_HOUSEHOLDS, householdId)

/** The phones that may control this nursery now: they may watch it, and their person's role allows more than that. */
export const phonesInControl = async (householdId: string, nurseryId: string): Promise<string[]> => (await query<{ id: string }>(
  `select d.id
     from devices d
     join members m on m.id = d.member_id
    where d.household_id = $1 and d.kind = 'member' and d.revoked_at is null
      and m.removed_at is null and (m.access_expires_at is null or m.access_expires_at > now())
      and m.access_role::text = any($3::text[])
      and $2::uuid in (select member_nursery_ids(m.id))`,
  [householdId, nurseryId, MEMBER_ROLES.filter(role => can({ kind: 'member', memberId: '', role }, 'room.control'))]
)).map(({ id }) => id)
