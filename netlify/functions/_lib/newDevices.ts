import { query, transaction, type Statement } from './db'
import { HttpError } from './http'
import { TOO_NEW } from '../../../types/monitor'

// A phone or nursery device waits after it joined a family before it may take
// away what was there before it. Everything else works at once. Checked here,
// beside the database functions, which know who may do what but not for how long
// a device has been there.
//
// A device only waits while another linked one, past its own wait or there
// before it, could do the same thing instead. So the oldest that can do it never
// waits. If all of those are lost but still linked, the new one does wait.

export const WAIT_DAYS = 7
/** Devices linked before the rule existed don't wait, and nobody is told of them. */
let since = '2027-01-02T00:00:00Z'
export const useStartForTests = (start: string): void => { since = start }
export const ruleStart = (): string => since

/** SQL: when device `d` joined the family it is in. A nursery device keeps its row when it moves to another family. */
export const joinedAt = (d: string): string => `(case when ${d}.kind = 'nursery' then coalesce(
  (select max(j.at) from family_events j where j.household_id = ${d}.household_id and j.subject_device_id = ${d}.id
      and j.kind in ('nursery_added', 'nursery_replaced')), ${d}.created_at) else ${d}.created_at end)`

/** SQL: when device `d` was last moved to another person ("Yes, both are me"), which may let it do more. */
const movedAt = (d: string): string => `(select max(j.at) from family_events j
  where j.household_id = ${d}.household_id and j.subject_device_id = ${d}.id and j.kind = 'entries_merged')`

/** SQL: from when the wait of device `d` counts. What it may not remove yet goes by joinedAt. */
const countsFrom = (d: string): string => `greatest(${joinedAt(d)}, ${movedAt(d)})`

/** SQL: device `d` is past its own 7 days, or was there before the rule. */
export const pastWait = (d: string): string => `${countsFrom(d)} < greatest(now() - interval '${WAIT_DAYS} days', '${since}'::timestamptz)`

/** SQL: device `d` doesn't wait, or not any more. A family's first phone and first nursery device never do, unless moved. */
const settled = (d: string): string => `(${pastWait(d)}
  or ${movedAt(d)} is null
     and not exists (select 1 from devices f where f.household_id = ${d}.household_id and f.kind = ${d}.kind and ${joinedAt('f')} < ${joinedAt(d)}))`

/** SQL: a CTE, the device in $1. `until` is null if it doesn't wait. */
export const ME = (name = 'me'): string => `${name} as materialized (
  select d.id, d.household_id, d.kind, d.member_id, m.access_role, ${countsFrom('d')} as joined,
         case when not ${settled('d')} then ${countsFrom('d')} + interval '${WAIT_DAYS} days' end as until
    from devices d left join members m on m.id = d.member_id where d.id = $1::uuid
)`

/** SQL: another device that doesn't wait, or not for this one, and for which `able` holds: `o` is the device, `p` its person. */
export const another = (able: string, me = 'me'): string => `exists (
  select 1 from devices o left join members p on p.id = o.member_id
   where o.household_id = ${me}.household_id and o.id <> ${me}.id and o.revoked_at is null
     and (o.kind = 'nursery' and exists (select 1 from monitors r where r.id = o.monitor_id and r.removed_at is null)
          or p.id is not null and p.removed_at is null and (p.access_expires_at is null or p.access_expires_at > now()))
     and (${able}) and (${settled('o')} or ${countsFrom('o')} < ${me}.joined))`

const MANAGES = (target: string): string => `(o.kind = 'nursery' or family_role_manages(p.access_role, ${target}.access_role))`

/** SQL: person `m` was in the family before `me`. */
const OLDER = (m: string): string => `coalesce((select min(x.created_at) from devices x where x.member_id = ${m}.id and x.revoked_at is null), ${m}.created_at) < me.joined`

// SQL: when `me` may do it, or null if it may now. Whether it ever may is not looked at.
/** Take away phone `d` of person `m`, and with it their account. */
export const phoneFrom = (d: string, m: string): string => `(case when me.until is not null
  and (${joinedAt(d)} < me.joined or (${d}.member_id is distinct from me.member_id and ${m}.access_role in ('owner', 'admin'))
       or (${m}.account_id is not null and ${OLDER(m)}))
  and ${another(`o.id <> ${d}.id and (o.member_id = ${d}.member_id or ${MANAGES(m)})`)} then me.until end)`
/** Remove person `m`, or their way back in. */
export const personFrom = (m: string): string => `(case when me.until is not null and ${m}.id is distinct from me.member_id
  and (${m}.access_role in ('owner', 'admin') or ${OLDER(m)})
  and ${another(MANAGES(m))} then me.until end)`
/** Connect an account to one's own person, or disconnect it. */
const accountFrom = (): string => `(case when me.until is not null and ${another('o.member_id = me.member_id')} then me.until end)`
/** Remove nursery `n`, or put another device in it. */
export const nurseryFrom = (n: string): string => `(case when me.until is not null
  and exists (select 1 from devices x where x.monitor_id = ${n}.id and x.kind = 'nursery' and x.revoked_at is null and ${joinedAt('x')} < me.joined)
  and ${another("p.access_role in ('owner', 'admin')")} then me.until end)`
/** Let in who asks with request `r` and invitation `i`: a nursery device, and only if it makes an owner's or admin's phone. */
export const letInFrom = (r: string, i: string): string => `(case when me.until is not null and me.kind = 'nursery' and case ${r}.purpose
    when 'nursery_pairing' then not exists (select 1 from members w where w.household_id = ${r}.household_id and w.access_role = 'owner' and w.removed_at is null)
    when 'member' then ${i}.grant_role = 'admin'
    when 'device' then exists (select 1 from members w where w.id = ${i}.target_member_id and w.access_role in ('owner', 'admin'))
    else false end
  and ${another("o.kind = 'nursery' or p.access_role in ('owner', 'admin')")} then me.until end)`

// A statement that fails while `me` has to wait, and ends the transaction it is
// in: there is no other way to stop one from outside a database function. The
// time travels in the message.
export const STOP = `(case when s.until is not null then 'wait until ' || to_char(s.until at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') end)::int`
const stop = (from: string, source: string): string => `with ${ME()}
  select ${STOP}
    from (select ${from} as until from me ${source}) s`

/** Who may not do it at all hears that instead, from the function that follows. */
const MAY = (m: string): string => `(me.kind = 'nursery' or ${m}.id = me.member_id or family_role_manages(me.access_role, ${m}.access_role))`

export const phoneWait = (deviceId: string, phoneId: string): Statement => [stop(phoneFrom('d', 'm'),
  `join devices d on d.id = $2::uuid and d.household_id = me.household_id and d.kind = 'member' and d.revoked_at is null
   join members m on m.id = d.member_id and ${MAY('m')}`), [deviceId, phoneId]]
export const personWait = (deviceId: string, memberId: string): Statement => [stop(personFrom('m'),
  `join members m on m.id = $2::uuid and m.household_id = me.household_id and m.removed_at is null and ${MAY('m')}`), [deviceId, memberId]]
export const ownAccountWait = (deviceId: string): Statement => [stop(accountFrom(), ''), [deviceId]]
export const nurseryWait = (deviceId: string, nurseryId: string): Statement => [stop(nurseryFrom('n'),
  `join monitors n on n.id = $2::uuid and n.household_id = me.household_id and n.removed_at is null and me.access_role in ('owner', 'admin')`), [deviceId, nurseryId]]
/** For the phone that asked: the nursery its request would put another device in. */
export const claimWait = (deviceId: string, requestId: string): Statement => [stop(nurseryFrom('n'),
  `join pairing_requests r on r.id = $2::uuid and r.claimed_by_device_id = me.id and r.status = 'pending'
   join monitors n on n.id = r.replaces_monitor_id and n.household_id = me.household_id and n.removed_at is null`), [deviceId, requestId]]
export const letInWait = (deviceId: string, requestId: string): Statement => [stop(letInFrom('r', 'i'),
  `join pairing_requests r on r.id = $2::uuid and r.household_id = me.household_id and r.status = 'pending'
   join pairing_invites i on i.id = r.invite_id`), [deviceId, requestId]]

/** Clients that know `reason` say the time themselves, in their own time zone. */
export const asTooNew = (error: unknown): unknown => {
  const until = error instanceof Error && /wait until (\d{4}-\d\d-\d\dT[\d:]+Z)/.exec(error.message)?.[1]
  return until ? new HttpError(409, TOO_NEW, { reason: 'too_new', until }) : error
}

/** Runs one of the statements above by itself. */
export const checkWait = async ([text, params]: Statement): Promise<void> => {
  try {
    await query(text, params)
  } catch (error) {
    throw asTooNew(error)
  }
}

/**
 * Does `action` unless the device has to wait. Under the family's lock, so it
 * is decided on how things are then. Not with `lock: false`, for a function that
 * locks two families: having one of them already could block another like it.
 */
export const unlessWaiting = async <Row>(wait: Statement, action: Statement, { lock = true } = {}): Promise<Row[]> => {
  try {
    const steps = await transaction([...(lock ? [['select lock_family_actor($1)', [wait[1][0]]] as Statement] : []), wait, action])
    return steps[steps.length - 1] as Row[]
  } catch (error) {
    throw asTooNew(error)
  }
}
