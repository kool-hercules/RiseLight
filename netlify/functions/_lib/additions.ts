import { CAME_IN } from './accountNotices'
import { query } from './db'
import { ME, ruleStart } from './newDevices'
import type { AuthContext } from './server'
import { can } from './permissions'
import type { MemberRole, NewAddition, SignInProvider } from '../../../types/monitor'

// The owner and every admin hear of each phone and nursery device that joins,
// until each of them has answered, and of each that became another person's by
// joining two entries. Admins also hear that the owner connected an
// account, which only the owner can undo.

/**
 * Those still linked before those that are gone, or signing in and out often
 * enough would push out one that is linked. Then the newest: a phone that
 * answered only for itself is sent the same ones again.
 */
const TOLD_AT_ONCE = 50

/**
 * What this person hasn't answered yet, oldest first. Not what came before
 * them, nor this device itself. What came in through an account says which of
 * those accounts' notices can name it: only the device knows which of them it
 * has answered. To be read before the notices themselves, so that none is said
 * to name a device that came in after it was read. Comes with the list of
 * nurseries, which must never fail for it: null if they can't be read.
 */
export const newAdditions = async ({ device, member, actor }: AuthContext): Promise<NewAddition[] | null> => {
  if (!member || !can(actor, 'family.view_devices')) return []
  try {
    const rows = await query<{
      id: string; kind: NewAddition['kind']; at: string; device_name: string | null; room: string | null; person: string | null
      role: MemberRole | null; was: string | null; provider: SignInProvider | null; by: string | null; here: boolean; gone: boolean
      account: SignInProvider | null; phone_id: string | null; nursery_id: string | null; may: boolean; listed_in: number[] | null
    }>(
      `${CAME_IN('')}
       select e.id, e.kind, e.at, d.display_name as device_name, coalesce(r.display_name, e.detail->>'name') as room, m.display_name as person,
              m.access_role::text as role, e.detail->>'fromName' as was, e.detail->>'provider' as provider,
              case when e.kind in ('device_signed_in', 'entries_merged', 'account_connected') then null else coalesce(ar.display_name, a.display_name) end as by,
              coalesce(e.actor_device_id = me.id, false) as here,
              e.kind <> 'account_connected' and (d.id is null or d.revoked_at is not null) as gone,
              (select i.provider from account_identities i where i.account_id = m.account_id) as account,
              case when d.kind = 'member' then d.id end as phone_id, case when d.kind = 'nursery' then r.id end as nursery_id,
              coalesce(d.kind = 'nursery' or m.id = me.member_id or family_role_manages(me.access_role, m.access_role), false) as may,
              (select jsonb_agg(distinct s.root) from came_in s where s.event_id = e.id and not s.is_account
                  and (exists (select 1 from let_in l where l.root = s.root and l.device_id = d.id)
                       or exists (select 1 from let_in_nursery l where l.root = s.root and l.device_id = d.id))) as listed_in
         from me
         join members mine on mine.id = me.member_id
         join family_events e on e.household_id = me.household_id and e.at > greatest(mine.created_at, $2::timestamptz)
         left join devices d on d.id = e.subject_device_id
         left join members m on m.id = coalesce(case when e.kind <> 'account_connected' then d.member_id end, e.subject_member_id)
         left join monitors r on r.id::text = e.detail->>'nurseryId'
         left join devices a on a.id = e.actor_device_id
         left join monitors ar on a.kind = 'nursery' and ar.id = a.monitor_id
        where (e.kind in ('member_joined', 'device_added', 'device_signed_in', 'entries_merged', 'nursery_added', 'nursery_replaced')
               or e.kind = 'account_connected' and me.access_role = 'admin' and m.access_role = 'owner' and m.account_id is not null)
          and e.subject_device_id is distinct from me.id
          and not exists (select 1 from family_events f where f.household_id = me.household_id and f.kind = 'addition_confirmed'
                             and f.subject_member_id = me.member_id and f.detail->>'additionId' = e.id::text)
        order by gone, e.id desc limit ${TOLD_AT_ONCE}`,
      [device.id, ruleStart()]
    )
    return rows.sort((a, b) => Number(a.id) - Number(b.id)).map(row => ({
      id: Number(row.id), kind: row.kind, at: row.at, person: row.person, role: row.role, provider: row.provider, by: row.by, here: row.here, gone: row.gone, ...(row.was && { was: row.was }),
      ...(row.listed_in && { listedIn: row.listed_in }),
      name: row.kind === 'nursery_added' || row.kind === 'nursery_replaced' ? row.room : row.device_name,
      remove: row.gone || !row.may || row.kind === 'account_connected' ? null
        : row.phone_id ? { phone: row.phone_id, ...(row.account && { disconnects: row.account }) }
          // Another device took a room's place: removing the room would take more than that.
          : row.nursery_id && row.kind === 'nursery_added' ? { nursery: row.nursery_id } : null
    }))
  } catch (error) {
    console.error('Reading new devices failed', error instanceof Error ? error.message : 'Unknown error')
    return null
  }
}

/**
 * This person knows about it, and isn't told again on any device. Said on the
 * phone that let it in, on one that joined later, or on one that still has to
 * wait (newDevices.ts), it counts for that phone only, which remembers it
 * itself: whoever added it could say it there.
 */
export const noteAddition = async ({ device, member, actor }: AuthContext, eventId: number): Promise<void> => {
  if (!member || !can(actor, 'family.view_devices')) return
  await query(
    `with ${ME()}
     insert into family_events (household_id, actor_member_id, actor_device_id, kind, subject_member_id, detail)
     select d.household_id, d.member_id, d.id, 'addition_confirmed', d.member_id, jsonb_build_object('additionId', e.id)
       from me join devices d on d.id = me.id
       join family_events e on e.household_id = d.household_id and e.id = $2::bigint
      where d.revoked_at is null and e.actor_device_id is distinct from d.id and me.until is null and me.joined < e.at
        and not exists (select 1 from family_events f where f.household_id = d.household_id and f.kind = 'addition_confirmed'
                           and f.subject_member_id = d.member_id and f.detail->>'additionId' = e.id::text)`,
    [device.id, eventId])
}
