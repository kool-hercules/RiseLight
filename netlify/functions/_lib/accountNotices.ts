import { query, transaction } from './db'
import { can } from './permissions'
import { forgettingSignInsOf } from './signIn'
import { another, asTooNew, joinedAt, ME, pastWait, STOP } from './newDevices'
import type { AuthContext } from './server'
import type { ConnectionChange, LetIn, LetInNursery, NewConnection, RaisedRole, SignInProvider } from '../../../types/monitor'

const SHOWN_FOR_DAYS = 14

/**
 * `signsInWith`: how this device's person can sign in, if they connected an
 * account and that way is offered. `accounts`: there is anything to show about
 * accounts. While none can be connected that is only for who has one, to
 * disconnect it. Never a reason to fail.
 */
export const accountOf = async ({ actor, member }: AuthContext, offered: readonly SignInProvider[]): Promise<{ signsInWith?: SignInProvider; accounts?: true }> => {
  if (!member) return {}
  const [row] = await query<{ provider: SignInProvider }>(
    'select i.provider from members m join account_identities i on i.account_id = m.account_id where m.id = $1', [member.id]).catch(() => [])
  return {
    ...(row && offered.includes(row.provider) && { signsInWith: row.provider }),
    ...((row || (offered.length && can(actor, 'invite.own_device'))) && { accounts: true })
  }
}

/**
 * Who came in through each connected account ("root", the event it was
 * connected with), for the family of the device in $1. An account lets in the
 * devices that sign in with it, until it is disconnected; so a later one is not
 * mixed up with it. Each of those lets in whoever it approves or invited, and
 * whatever an account connected on it lets in, and so on. A nursery counts too,
 * because it approves phones. IDs only grow, so this ends.
 *
 *   came_in        every step, also devices that are gone by now
 *   let_in         devices of people that still have access. `wholly`: nothing else
 *                  links that person to the family. `allowed`: $1 may remove them
 *   let_in_nursery nursery devices that still are linked. `added`: with a room of
 *                  their own, not in one the family had already
 *   raised         people of the family whose role was last changed that way, and
 *                  isn't what it was before
 */
export const CAME_IN = (roots: string): string => `with recursive me as materialized (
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
           and e.kind in ('device_added', 'member_joined', 'nursery_added', 'nursery_replaced', 'account_connected')
        or e.kind in ('device_added', 'member_joined') and exists (
             select 1 from pairing_requests r
               join pairing_invites i on i.id = r.invite_id and i.created_by_device_id = b.device_id
               join family_events j on j.id = b.event_id and i.created_at >= j.at
              where r.approved_device_id = e.subject_device_id) end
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
), let_in_nursery as (
  select distinct b.root, d.id as device_id, r.id as monitor_id, r.display_name as name, me.access_role in ('owner', 'admin') as allowed,
         exists (select 1 from came_in s join family_events e on e.id = s.event_id
                  where s.root = b.root and e.kind = 'nursery_added' and e.detail->>'nurseryId' = r.id::text) as added
    from came_in b
    join devices d on d.id = b.device_id and d.kind = 'nursery' and d.revoked_at is null
    join monitors r on r.id = d.monitor_id and r.removed_at is null
    cross join me
   where not b.is_account
), role_changes as (
  select b.root, e.id, e.subject_member_id as member_id, e.detail->>'from' as was
    from came_in b
    join family_events e on e.actor_device_id = b.device_id and e.id > b.event_id
                        and e.kind in ('member_role_changed', 'ownership_transferred')
   where not b.is_account
), raised as (
  select c.root, m.id as member_id, m.display_name as name, m.access_role as role
    from (select root, member_id, max(id) as last, (array_agg(was order by id))[1] as was from role_changes group by root, member_id) c
    join members m on m.id = c.member_id and m.removed_at is null and (m.access_expires_at is null or m.access_expires_at > now())
   -- A babysitter's role can stay the same while their time is extended.
   where (m.access_role::text is distinct from c.was or m.access_role = 'sitter')
     and not exists (select 1 from family_events x where x.subject_member_id = m.id and x.id > c.last
                        and x.kind in ('member_role_changed', 'ownership_transferred'))
     and not exists (select 1 from let_in l where l.root = c.root and l.member_id = m.id and l.wholly)
)`

const PEOPLE = (root: string): string => `(select coalesce(jsonb_agg(p.person order by p.name, p.member_id), '[]') from (
  select l.member_id, l.member_name as name,
         jsonb_build_object('name', l.member_name, 'devices', jsonb_agg(l.device_name order by l.device_name, l.device_id),
                            'wholly', l.wholly, 'removable', l.allowed) as person
    from let_in l where l.root = ${root} group by l.member_id, l.member_name, l.wholly, l.allowed) p)`

const NURSERIES = (root: string): string => `(select coalesce(jsonb_agg(jsonb_build_object(
    'id', y.device_id, 'name', y.name, 'added', y.added, 'removable', y.allowed) order by y.name, y.device_id), '[]')
  from let_in_nursery y where y.root = ${root})`
const ROLES = (root: string): string => `(select coalesce(jsonb_agg(jsonb_build_object(
    'name', y.name, 'role', y.role) order by y.name, y.member_id), '[]') from raised y where y.root = ${root})`

/**
 * What else those devices did, and undoing can't take back. It gives nobody
 * access, so it keeps no notice. Not what they did to each other. There is room
 * for 20, the worst first: a room can be renamed any number of times.
 */
const CHANGES = (root: string): string => `(select coalesce(jsonb_agg(y.change order by y.id), '[]') from (
  select distinct e.id, case when e.kind in ('member_removed', 'nursery_removed', 'nursery_replaced') then 1
                             when e.kind = 'device_revoked' then 2 when e.kind = 'nursery_renamed' then 4 else 3 end as rank, jsonb_build_object('kind', e.kind, 'to', case when e.kind = 'nursery_renamed' then e.detail->>'to' end,
           'name', case e.kind when 'device_revoked' then d.display_name when 'nursery_removed' then e.detail->>'name' when 'nursery_replaced' then r.display_name
                     when 'nursery_renamed' then e.detail->>'from' when 'invite_cancelled' then e.detail->>'label'
                     when 'join_rejected' then e.detail->>'displayName' else m.display_name end) as change
    from came_in b
    join family_events e on e.actor_device_id = b.device_id and e.id > b.event_id
    left join members m on m.id = e.subject_member_id
    left join devices d on d.id = e.subject_device_id
    left join monitors r on e.kind = 'nursery_replaced' and r.id::text = e.detail->>'nurseryId' and r.removed_at is null
   where b.root = ${root} and not b.is_account and case
     when e.kind = 'member_removed' then not exists (select 1 from came_in s join family_events j on j.id = s.event_id
            where s.root = b.root and j.kind = 'member_joined' and s.member_id = e.subject_member_id)
     when e.kind = 'device_revoked' then not exists (select 1 from came_in s where s.root = b.root and s.device_id = e.subject_device_id)
     when e.kind = 'account_disconnected' then not exists (select 1 from came_in s where s.root = b.root and s.is_account and s.ended = e.id)
     -- Once a room, and not once the family has a device of its own there again.
     when e.kind = 'nursery_replaced' and (r.id is null
       or exists (select 1 from came_in s join family_events j on j.id = s.event_id
                   where s.root = b.root and j.kind = 'nursery_replaced' and j.detail->>'nurseryId' = e.detail->>'nurseryId' and j.id > e.id)
       or exists (select 1 from devices o where o.monitor_id = r.id and o.kind = 'nursery' and o.revoked_at is null
                   and not exists (select 1 from came_in s where s.root = b.root and s.device_id = o.id))) then false
     when e.kind in ('nursery_removed', 'nursery_renamed', 'nursery_replaced') then not exists (select 1 from came_in s join family_events j on j.id = s.event_id
            where s.root = b.root and j.kind = 'nursery_added' and j.detail->>'nurseryId' = e.detail->>'nurseryId')
     when e.kind = 'invite_cancelled' then not exists (select 1 from pairing_invites i join came_in s on s.root = b.root and s.device_id = i.created_by_device_id
            where i.id::text = e.detail->>'inviteId')
     when e.kind = 'join_rejected' then not exists (select 1 from pairing_requests r join pairing_invites i on i.id = r.invite_id
            join came_in s on s.root = b.root and s.device_id = i.created_by_device_id where r.id::text = e.detail->>'requestId')
     else false end
   order by rank, e.id desc limit 20) y)`

/** This person said it was them, or that it's fine: see confirmConnection. */
const CONFIRMED = `exists (select 1 from family_events f where f.household_id = me.household_id and f.kind = 'connection_confirmed'
  and f.subject_member_id = me.member_id and f.detail->>'connectionId' = b.root::text)`

/**
 * Accounts connected to this person, or to someone they manage: lately, or
 * longer ago while somebody they let in still has access, a nursery device or a
 * role somebody got that way included, also once the account itself is
 * disconnected. Whoever connects one to a phone that isn't theirs could come
 * back with it, so its owner hears of it on every device, the one it was done on
 * included. Not on a device that came in that way: it can't undo it.
 * Comes with the list of nurseries, which must never fail for it: null if they
 * can't be read.
 */
export const newConnections = async ({ device, member }: AuthContext): Promise<NewConnection[] | null> => {
  if (!member) return []
  try {
    const rows = await query<{
      id: string; provider: NewConnection['provider']; at: string; name: string; you: boolean; here: boolean
      connected: boolean; let_in: LetIn[]; nurseries: LetInNursery[]; roles: RaisedRole[]; changes: ConnectionChange[]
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
            and not ${CONFIRMED}
       )
       select n.*, ${PEOPLE('n.id')} as let_in, ${NURSERIES('n.id')} as nurseries, ${ROLES('n.id')} as roles, ${CHANGES('n.id')} as changes
         from notices n
        where (n.connected and n.at > now() - make_interval(days => $2)) or exists (select 1 from let_in l where l.root = n.id)
           or exists (select 1 from let_in_nursery l where l.root = n.id) or exists (select 1 from raised l where l.root = n.id)
        order by n.id`,
      [device.id, SHOWN_FOR_DAYS]
    )
    return rows.map(({ id, provider, at, name, you, here, connected, let_in: letIn, nurseries, roles, changes }) =>
      ({ id: Number(id), provider, at, memberName: name, you, here, connected, letIn, nurseries, roles, changes }))
  } catch (error) {
    console.error('Reading new connections failed', error instanceof Error ? error.message : 'Unknown error')
    return null
  }
}

type Refused = 'not found' | 'not authorized' | 'came in with it'

/** Whether this device may answer the notice: it is told of it, or was. */
const mayAnswer = async (deviceId: string, eventId: number): Promise<Refused | null> => {
  const [found] = await query<{ allowed: boolean; came_in: boolean }>(
    `${CAME_IN('and c.id = $2::bigint')} select m.id = me.member_id or family_role_manages(me.access_role, m.access_role) as allowed,
            exists (select 1 from came_in s where not s.is_account and s.device_id = me.id) as came_in
       from came_in b join members m on m.id = b.member_id cross join me where b.event_id = b.root`, [deviceId, eventId])
  if (!found) return 'not found'
  if (!found.allowed) return 'not authorized'
  return found.came_in ? 'came in with it' : null
}

/**
 * "That was me": that person isn't told again, on any device they get later.
 * Said on the phone it was connected on it counts for that phone only, which
 * remembers it itself: whoever had borrowed the phone could say it too. So it
 * does on a device that still has to wait (newDevices.ts).
 */
export const confirmConnection = async ({ device, member }: AuthContext, eventId: number): Promise<Refused | null> => {
  if (!member) return 'not authorized'
  const refused = await mayAnswer(device.id, eventId)
  if (refused) return refused
  await query(
    `with ${ME('acting')}
     insert into family_events (household_id, actor_member_id, actor_device_id, kind, subject_member_id, detail)
     select me.household_id, me.member_id, me.id, 'connection_confirmed', me.member_id, jsonb_build_object('connectionId', b.id)
       from (select d.id, d.household_id, d.member_id from devices d where d.id = $1 and d.revoked_at is null) me
       join (select e.id, e.id as root, e.household_id, e.actor_device_id from family_events e where e.id = $2::bigint) b
         on b.household_id = me.household_id and b.actor_device_id is distinct from me.id
      where not ${CONFIRMED} and (select until from acting) is null`, [device.id, eventId])
  return null
}

export type Undone = {
  previousRooms: string[]
  removedNurseryIds: string[]
  stillLinked: LetIn[]
  nurseries: LetInNursery[]
  roles: RaisedRole[]
  /** The next phone approved on a nursery device becomes the owner. */
  noOwner: boolean
}

/**
 * "That wasn't me": everybody who came in through the account is out, their
 * open invitations are cancelled, and the account is disconnected if it still
 * is connected. All or nothing, under the family's lock, so that nobody gets
 * in between. Who this device may not remove stays, and is named.
 *
 * Nursery devices that came in that way only go if they are in `nurseryIds`:
 * one may be the family's own iPad. A room they brought goes with them, unless
 * it is the last one; a room the family had stays, without a device.
 *
 * A device that has to wait may do it only if all that goes came after it.
 */
export const undoConnection = async ({ device, member }: AuthContext, eventId: number, nurseryIds: string[]): Promise<Undone | Refused> => {
  if (!member) return 'not authorized'
  const cameIn = CAME_IN('and c.id = $2::bigint')
  const given = [device.id, eventId]
  const refused = await mayAnswer(device.id, eventId)
  if (refused) return refused

  const leaving = `${cameIn} select distinct member_id from let_in where wholly and allowed`
  const connected = `${cameIn} select m.id as member_id, b.event_id
      from came_in b join members m on m.id = b.member_id and m.removed_at is null and m.account_id is not null cross join me
     where b.is_account and b.ended is null and (m.id = me.member_id or family_role_manages(me.access_role, m.access_role))`
  const chosen = [...given, nurseryIds]
  const leavingNurseries = `${cameIn} select device_id, monitor_id, added from let_in_nursery where allowed and device_id = any($3::uuid[])`
  // Another one could: who may answer the notice, or a nursery device. One that came in
  // that way can't undo it, but can remove the same devices: it counts once past its own 7 days.
  const older = `${cameIn}, ${ME('acting')}
    select ${STOP} from (select acting.until from acting cross join me
      where acting.until is not null
        and (exists (select 1 from let_in l join devices d on d.id = l.device_id where l.allowed and ${joinedAt('d')} < acting.joined)
             or exists (select 1 from let_in_nursery l join devices d on d.id = l.device_id where l.allowed and l.device_id = any($3::uuid[]) and ${joinedAt('d')} < acting.joined)
             or exists (select 1 from (${connected}) c join family_events e on e.id = c.event_id where e.at < acting.joined))
        and ${another(`(${pastWait('o')} or not exists (select 1 from came_in c where not c.is_account and c.device_id = o.id))
             and (o.kind = 'nursery' or exists (select 1 from came_in b join members t on t.id = b.member_id
                    where b.event_id = b.root and (t.id = p.id or family_role_manages(p.access_role, t.access_role))))`, 'acting')}) s`
  const steps = await transaction([
    ['select lock_family_actor($1)', [device.id]],
    [older, chosen],
    // Whoever undoes it has seen who came in that way, so additions.ts doesn't tell them of each.
    [`${cameIn}, ${ME('acting')} insert into family_events (household_id, actor_member_id, actor_device_id, kind, subject_member_id, detail)
      select me.household_id, me.member_id, me.id, 'addition_confirmed', me.member_id, jsonb_build_object('additionId', s.event_id)
        from me join came_in s on not s.is_account where (select until from acting) is null`, given],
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
    [`${forgettingSignInsOf(`any(array(select member_id from (${connected}) x))`)} select disconnect_account($1, c.member_id) from (select distinct member_id from (${connected}) x) c`, given],
    [`with leaving as materialized (${leavingNurseries})
      select l.monitor_id, remove_nursery($1, l.monitor_id) as result from leaving l
       where l.added and exists (select 1 from monitors n join devices d on d.id = $1 and d.household_id = n.household_id
                                  where n.removed_at is null and n.id not in (select monitor_id from leaving where added))`, chosen],
    [`with leaving as materialized (${leavingNurseries}), gone as (
        update devices d set revoked_at = now(), revoked_by_member_id = (select member_id from devices where id = $1::uuid)
          from leaving l where d.id = l.device_id and d.revoked_at is null
        returning d.id, d.household_id, d.monitor_id
      ), logged as (
        insert into family_events (household_id, actor_member_id, actor_device_id, kind, subject_device_id, detail)
        select g.household_id, a.member_id, a.id, 'device_revoked', g.id, jsonb_build_object('nurseryId', g.monitor_id)
          from gone g join devices a on a.id = $1::uuid
      )
      select jsonb_build_object('previousRooms', to_jsonb(rotate_nursery_rooms(array(select monitor_id from gone)))) as result`, chosen],
    [`${cameIn} select ${PEOPLE('$2::bigint')} as still_linked, ${NURSERIES('$2::bigint')} as nurseries, ${ROLES('$2::bigint')} as roles,
             not exists (select 1 from members o where o.household_id = me.household_id and o.access_role = 'owner' and o.removed_at is null) as no_owner
        from me`, given]
  ]).catch(error => { throw asTooNew(error) }) as { result: { previousRooms: string[] }; monitor_id: string; still_linked: LetIn[]; nurseries: LetInNursery[]; roles: RaisedRole[]; no_owner: boolean }[][]
  const [left] = steps[9]
  return {
    previousRooms: [steps[4], steps[5], steps[7], steps[8]].flat().flatMap(({ result }) => result.previousRooms),
    removedNurseryIds: steps[7].map(row => row.monitor_id),
    stillLinked: left.still_linked, nurseries: left.nurseries, roles: left.roles, noOwner: left.no_owner
  }
}
