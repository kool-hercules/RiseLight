import { query, transaction } from './db'
import { forgettingSignInsOf } from './signIn'
import type { AuthContext } from './server'
import type { LetIn, NewConnection, SignInProvider } from '../../../types/monitor'

const SHOWN_FOR_DAYS = 14

/** How this device's person can sign in, if they connected an account and that way is offered. Never a reason to fail. */
export const signsInWith = async ({ member }: AuthContext, offered: readonly SignInProvider[]): Promise<SignInProvider | null> => {
  if (!member || !offered.length) return null
  const [row] = await query<{ provider: SignInProvider }>(
    'select i.provider from members m join account_identities i on i.account_id = m.account_id where m.id = $1', [member.id]).catch(() => [])
  return row && offered.includes(row.provider) ? row.provider : null
}

/**
 * Who came in through each connected account ("root", the event it was
 * connected with), for the family of the device in $1. An account lets in the
 * devices that sign in with it, until it is disconnected; so a later one is not
 * mixed up with it. Each of those lets in whoever it approves, and whatever an
 * account connected on it lets in, and so on. A nursery counts too, because it
 * approves phones. IDs only grow, so this ends.
 *
 *   came_in   every step, also devices that are gone by now
 *   let_in    devices of people that still have access. `wholly`: nothing else
 *             links that person to the family. `allowed`: $1 may remove them
 */
const CAME_IN = (roots: string): string => `with recursive me as materialized (
  select d.id, d.household_id, d.member_id, m.access_role
    from devices d join members m on m.id = d.member_id where d.id = $1::uuid
), came_in as (
  select c.id as root, c.id as event_id, true as is_account, null::uuid as device_id, c.subject_member_id as member_id,
         (select min(x.id) from family_events x where x.household_id = c.household_id and x.id > c.id
             and x.kind = 'account_disconnected' and x.subject_member_id = c.subject_member_id) as ended
    from family_events c
   where c.household_id = (select household_id from me) and c.kind = 'account_connected' and c.subject_member_id is not null ${roots}
  union
  select b.root, e.id, e.kind = 'account_connected', e.subject_device_id, e.subject_member_id,
         case when e.kind = 'account_connected' then
           (select min(x.id) from family_events x where x.household_id = e.household_id and x.id > e.id
               and x.kind = 'account_disconnected' and x.subject_member_id = e.subject_member_id) end
    from came_in b
    join family_events e on e.household_id = (select household_id from me) and e.id > b.event_id and case
      when b.is_account then e.kind in ('device_signed_in', 'entries_merged') and e.subject_member_id = b.member_id
                             and (b.ended is null or e.id < b.ended)
      else e.actor_device_id = b.device_id
           and e.kind in ('device_added', 'member_joined', 'nursery_added', 'nursery_replaced', 'account_connected') end
), let_in as (
  select distinct b.root, d.id as device_id, d.display_name as device_name, m.id as member_id, m.display_name as member_name,
         m.id = me.member_id or family_role_manages(me.access_role, m.access_role) as allowed,
         not exists (select 1 from devices o where o.member_id = m.id and o.revoked_at is null
                        and not exists (select 1 from came_in s where s.root = b.root and not s.is_account and s.device_id = o.id))
         and (m.account_id is null
              or exists (select 1 from came_in s where s.root = b.root and s.is_account and s.ended is null and s.member_id = m.id)) as wholly
    from came_in b
    join devices d on d.id = b.device_id and d.kind = 'member' and d.revoked_at is null
    join members m on m.id = d.member_id and m.removed_at is null and (m.access_expires_at is null or m.access_expires_at > now())
    cross join me
   where not b.is_account
)`

const PEOPLE = (root: string): string => `(select coalesce(jsonb_agg(p.person order by p.name, p.member_id), '[]') from (
  select l.member_id, l.member_name as name,
         jsonb_build_object('name', l.member_name, 'devices', jsonb_agg(l.device_name order by l.device_name, l.device_id),
                            'wholly', l.wholly, 'removable', l.allowed) as person
    from let_in l where l.root = ${root} group by l.member_id, l.member_name, l.wholly, l.allowed) p)`

/**
 * Accounts connected to this person, or to someone they manage: lately, or
 * longer ago while somebody they let in still has access, also once the account
 * itself is disconnected. Whoever connects one to a phone that isn't theirs
 * could come back with it, so its owner hears of it on every device, the one it
 * was done on included. Not on a device that came in that way: it can't undo it.
 * Comes with the list of nurseries, which must never fail for it.
 */
export const newConnections = async ({ device, member }: AuthContext): Promise<NewConnection[]> => {
  if (!member) return []
  try {
    const rows = await query<{
      id: string; provider: NewConnection['provider']; at: string; name: string; you: boolean; here: boolean
      connected: boolean; let_in: LetIn[]; rooms: string[]
    }>(
      `${CAME_IN('')}, notices as (
         select e.id, e.detail->>'provider' as provider, e.at, m.display_name as name, m.id = me.member_id as you,
                coalesce(e.actor_device_id = me.id, false) as here,
                m.removed_at is null and m.account_id is not null and b.ended is null as connected
           from came_in b
           join family_events e on e.id = b.event_id
           join members m on m.id = e.subject_member_id
           cross join me
          where b.event_id = b.root
            and (m.id = me.member_id or family_role_manages(me.access_role, m.access_role))
            and not exists (select 1 from came_in s where s.root = b.root and not s.is_account and s.device_id = me.id)
       )
       select n.*, ${PEOPLE('n.id')} as let_in,
              array(select distinct r.display_name from came_in s
                      join devices d on d.id = s.device_id and d.kind = 'nursery' and d.revoked_at is null
                      join monitors r on r.id = d.monitor_id and r.removed_at is null
                     where s.root = n.id and not s.is_account) as rooms
         from notices n
        where (n.connected and n.at > now() - make_interval(days => $2)) or exists (select 1 from let_in l where l.root = n.id)
        order by n.id`,
      [device.id, SHOWN_FOR_DAYS]
    )
    return rows.map(({ id, provider, at, name, you, here, connected, let_in: letIn, rooms }) =>
      ({ id: Number(id), provider, at, memberName: name, you, here, connected, letIn, rooms }))
  } catch (error) {
    console.error('Reading new connections failed', error instanceof Error ? error.message : 'Unknown error')
    return []
  }
}

export type Undone = { previousRooms: string[]; stillLinked: LetIn[] }

/**
 * "That wasn't me": everybody who came in through the account is out, their
 * open invitations are cancelled, and the account is disconnected if it still
 * is connected. All or nothing, under the family's lock, so that nobody gets
 * in between. Who this device may not remove stays, and is named.
 */
export const undoConnection = async ({ device, member }: AuthContext, eventId: number): Promise<Undone | 'not found' | 'not authorized' | 'came in with it'> => {
  if (!member) return 'not authorized'
  const cameIn = CAME_IN('and c.id = $2::bigint')
  const given = [device.id, eventId]
  const [found] = await query<{ allowed: boolean; came_in: boolean }>(
    `${cameIn} select m.id = me.member_id or family_role_manages(me.access_role, m.access_role) as allowed,
            exists (select 1 from came_in s where not s.is_account and s.device_id = me.id) as came_in
       from came_in b join members m on m.id = b.member_id cross join me where b.event_id = b.root`, given)
  if (!found) return 'not found'
  if (!found.allowed) return 'not authorized'
  if (found.came_in) return 'came in with it'

  const leaving = `${cameIn} select distinct member_id from let_in where wholly and allowed`
  const connected = `${cameIn} select distinct m.id as member_id
      from came_in b join members m on m.id = b.member_id and m.removed_at is null and m.account_id is not null cross join me
     where b.is_account and b.ended is null and (m.id = me.member_id or family_role_manages(me.access_role, m.access_role))`
  const steps = await transaction([
    ['select lock_family_actor($1)', [device.id]],
    [`with gone as materialized (${cameIn} select device_id from came_in where not is_account), rejected as (
        update pairing_requests r set status = 'rejected', decided_by_device_id = $1::uuid, decided_at = now()
          from pairing_invites i
         where i.id = r.invite_id and r.status = 'pending'
           and (i.created_by_device_id in (select device_id from gone) or r.claimed_by_device_id in (select device_id from gone))
      )
      update pairing_invites set revoked_at = now()
       where created_by_device_id in (select device_id from gone) and revoked_at is null
         and (consumed_at is null or exists (select 1 from pairing_requests r where r.invite_id = pairing_invites.id and r.status = 'pending'))`, given],
    [`${forgettingSignInsOf(`any(array(${leaving}))`)} select remove_member($1, l.member_id) as result from (${leaving}) l`, given],
    [`select revoke_device($1, l.device_id) as result from (${cameIn} select distinct device_id from let_in where allowed) l`, given],
    // Last: it also ends someone who has no device left.
    [`${forgettingSignInsOf(`any(array(${connected}))`)} select disconnect_account($1, c.member_id) from (${connected}) c`, given],
    [`${cameIn} select ${PEOPLE('$2::bigint')} as still_linked`, given]
  ]) as { result: { previousRooms: string[] }; still_linked: LetIn[] }[][]
  return {
    previousRooms: [...steps[2], ...steps[3]].flatMap(({ result }) => result.previousRooms),
    stillLinked: steps[5][0].still_linked
  }
}
