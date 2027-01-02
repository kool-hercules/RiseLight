import { endpoint, HttpError, json, only, routeId } from './_lib/http'
import { query } from './_lib/db'
import { accessChanged, nurseriesOf } from './_lib/connection'
import { accessEnded } from './_lib/notices'
import { familyChanges } from './_lib/familyMark'
import { before, closeRooms, PRESENCE_LIMIT_MS } from './_lib/rooms'
import { authenticate, clientApiLevel, databaseRule, isUuid, roomService } from './_lib/server'
import { can, type MemberRole } from './_lib/permissions'
import { waitingRequests } from './_lib/invites'
import { forgettingSignInsOf } from './_lib/signIn'
import { ME, personFrom, personWait, phoneFrom, phoneWait, unlessWaiting } from './_lib/newDevices'
import { deviceIdFromIdentity } from '../../utils/monitorIdentity'
import { DEVICE_NOT_FOUND, MEMBER_NOT_FOUND, type SignInProvider } from '../../types/monitor'

const REMOTE_INVITES_API_LEVEL = 2

/** In the family with an account, but on no device: nobody may be in it unseen. */
const AWAY = `m.removed_at is null and m.account_id is not null
  and not exists (select 1 from devices x where x.member_id = m.id and x.revoked_at is null)`

/** For somebody listed without a device. They watch nothing now, so no room has to close. False if it is nobody like that. */
const endWayBack = async (current: { id: string; household_id: string }, memberId: string): Promise<boolean> => {
  const away = `select m.id from members m where m.id = $2::uuid and m.household_id = $3::uuid and ${AWAY}`
  try {
    // Looked at under the family's lock: they may be signing in just now.
    const ended = await unlessWaiting(personWait(current.id, memberId),
      [`${forgettingSignInsOf(`(${away})`)} select disconnect_account($1, a.id) from (${away}) a`, [current.id, memberId, current.household_id]])
    return ended.length > 0
  } catch (error) {
    return databaseRule(error, { 'not authorized': new HttpError(403, 'This device cannot remove that person') })
  }
}

export default endpoint(async (request, context) => {
  only(request, ['GET', 'DELETE'])
  // Anybody may report a phone of their own; the database checks who may do what.
  const { device: current, actor } = await authenticate(request, request.method === 'DELETE' ? undefined : 'family.view_devices')

  if (request.method === 'DELETE') {
    // ?member=<id> removes a person with every phone they have; a device ID in
    // the path revokes that one phone, and the database disconnects its person's
    // account, or whoever has it could sign in again. ?keep=1 leaves the account connected.
    const { searchParams } = new URL(request.url)
    const memberId = searchParams.get('member')
    const targetId = memberId ?? routeId(request, 'family-devices')
    if (!isUuid(targetId)) throw new HttpError(400, 'Device ID required')

    await familyChanges(current.household_id, context)
    let previousRooms: string[]
    try {
      const [row] = await unlessWaiting<{ result: { previousRooms: string[] } }>(
        memberId !== null ? personWait(current.id, targetId) : phoneWait(current.id, targetId),
        [memberId !== null
          ? `${forgettingSignInsOf('$2::uuid')} select remove_member($1, $2) as result`
          : searchParams.get('keep') === '1'
            ? 'select revoke_device_keep_member($1, $2) as result'
            : `${forgettingSignInsOf('(select member_id from devices where id = $2::uuid)')} select revoke_lost_device($1, $2) as result`,
        [current.id, targetId]]
      )
      previousRooms = row.result.previousRooms
    } catch (error) {
      if (memberId === null && error instanceof Error && error.message.includes('device not found') && await endWayBack(current, targetId)) {
        return json({ revoked: true, disconnected: true })
      }
      return databaseRule(error, {
        'cannot revoke current device': new HttpError(400, 'The current device cannot revoke itself'),
        'use leave_family to leave': new HttpError(400, 'You cannot remove yourself'),
        'device not found': new HttpError(404, DEVICE_NOT_FOUND),
        'member not found': new HttpError(404, MEMBER_NOT_FOUND),
        'no account connected': new HttpError(409, 'They have no account to sign in with again', { reason: 'not_connected' }),
        'not authorized': new HttpError(403, memberId !== null ? 'This device cannot remove that person' : 'This device cannot revoke that device')
      })
    }

    // The rooms were rotated, so closing the old ones drops everyone. The
    // nursery and remaining viewers reconnect to the new room within
    // seconds; the revoked device's leftover media token only opens the
    // old, now empty room. If closing fails, the access is still revoked but a
    // view may still be open: say so, and expire-sitters.ts keeps trying.
    // The connection service is told about every nursery of the family, which
    // costs the ones not concerned only a reconnection.
    const closed = await Promise.all([
      closeRooms(previousRooms, context),
      accessChanged({ households: [current.household_id], nurseries: () => nurseriesOf(current.household_id) }, context),
      accessEnded(current.household_id, context).then(() => true)
    ])
    return json({ revoked: true, disconnected: closed.every(Boolean) })
  }

  const devices = await query<{
    id: string
    display_name: string
    role: string
    member_id: string
    member_name: string
    access_role: MemberRole
    access_expires_at: string | null
    last_seen_at: string | null
    revoked_at: string | null
    nursery_names: string[] | null
    signs_in_with: SignInProvider | null
    away: boolean
    phone_from: string | null
    person_from: string | null
  }>(
    `with ${ME()} select coalesce(d.id, m.id) as id, coalesce(d.display_name, 'No device linked') as display_name, d.id is null as away,
            (select i.provider from account_identities i where i.account_id = m.account_id) as signs_in_with, legacy_member_role(m.access_role)::text as role, m.id as member_id, m.display_name as member_name,
            m.access_role::text as access_role, m.access_expires_at, d.last_seen_at, d.revoked_at,
            case when exists (select 1 from member_nurseries s where s.member_id = m.id) then array(
              select n.display_name from monitors n where n.id in (select member_nursery_ids(m.id)) order by n.sort_order, n.created_at
            ) end as nursery_names,
            case when d.id is null then ${personFrom('m')} else ${phoneFrom('d', 'm')} end as phone_from, ${personFrom('m')} as person_from
       from me
       join members m on m.household_id = me.household_id
       left join devices d on d.member_id = m.id and d.kind = 'member' and d.revoked_at is null
      where m.removed_at is null and (d.id is not null or (${AWAY}))
      order by coalesce(d.created_at, m.created_at)`,
    [current.id]
  )

  const waiting = await waitingRequests(current, actor)
  // Nursery builds from before remote invites show any request in the slot
  // their QR code is in, without the role it asks for. They only get the kind
  // they know; the rest is approved on a phone.
  const pending = actor.kind === 'nursery' && clientApiLevel(request) < REMOTE_INVITES_API_LEVEL
    ? waiting.filter(item => item.purpose === 'nursery_pairing')
    : waiting

  let onlineIds = new Set<string>()
  try {
    // A phone counts as online whichever of the family's nurseries it watches.
    const rooms = await query<{ room_name: string }>(
      'select room_name from monitors where household_id = $1 and removed_at is null',
      [current.household_id]
    )
    // One limit for all rooms, and a room that can't be read hides only its own.
    const deadline = Date.now() + PRESENCE_LIMIT_MS
    const present = await Promise.all(rooms.map(room =>
      before(deadline, roomService().listParticipants(room.room_name)).catch(() => [])))
    onlineIds = new Set(present.flat().map(participant => deviceIdFromIdentity(participant.identity)))
  } catch {
    // Presence is best effort. Authorization data remains available.
  }

  return json({
    devices: devices.map(device => ({
      id: device.id,
      displayName: device.display_name,
      role: device.role,
      lastSeenAt: device.last_seen_at,
      online: onlineIds.has(device.id),
      current: device.id === current.id,
      revokedAt: device.revoked_at,
      ...(device.away && { noDevice: true }),
      ...(device.signs_in_with && { signsInWith: device.signs_in_with }),
      // The legacy role shows an admin as 'owner', so the client can't tell
      // whom it may revoke. Mirrors revoke_monitor_device.
      canRevoke: device.id !== current.id && !device.revoked_at
        && can(actor, 'device.revoke', { memberId: device.member_id, role: device.access_role }),
      ...(device.phone_from && { removableFrom: device.phone_from }),
      ...(device.person_from && { memberRemovableFrom: device.person_from }),
      memberId: device.member_id,
      memberName: device.member_name,
      canRemoveMember: can(actor, 'member.remove', { memberId: device.member_id, role: device.access_role }),
      accessRole: device.access_role,
      accessExpiresAt: device.access_expires_at,
      nurseryNames: device.nursery_names
    })),
    pending
  })
})
