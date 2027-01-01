import { endpoint, HttpError, json, only, routeId } from './_lib/http'
import { query } from './_lib/db'
import { accessChanged, nurseriesOf } from './_lib/connection'
import { accessEnded } from './_lib/notices'
import { before, closeRooms, PRESENCE_LIMIT_MS } from './_lib/rooms'
import { authenticate, clientApiLevel, databaseRule, isUuid, roomService } from './_lib/server'
import { can, type MemberRole } from './_lib/permissions'
import { waitingRequests } from './_lib/invites'
import { deviceIdFromIdentity } from '../../utils/monitorIdentity'
import { DEVICE_NOT_FOUND, MEMBER_NOT_FOUND } from '../../types/monitor'

const REMOTE_INVITES_API_LEVEL = 2

export default endpoint(async (request, context) => {
  only(request, ['GET', 'DELETE'])
  const { device: current, actor } = await authenticate(request, 'family.view_devices')

  if (request.method === 'DELETE') {
    // ?member=<id> removes a person with every phone they have; a device ID in
    // the path revokes that one phone.
    const memberId = new URL(request.url).searchParams.get('member')
    const targetId = memberId ?? routeId(request, 'family-devices')
    if (!isUuid(targetId)) throw new HttpError(400, 'Device ID required')

    let previousRooms: string[]
    try {
      // revoke_monitor_device keeps today's semantics on the member model (see
      // db/migrations/0002_family_access.sql). Its third argument is kept for
      // the legacy signature and ignored; the database names the new rooms.
      const [row] = await query<{ result: { previousRooms: string[] } }>(
        memberId !== null
          ? 'select remove_member($1, $2) as result'
          : 'select revoke_monitor_device($1, $2, null) as result',
        [current.id, targetId]
      )
      previousRooms = row.result.previousRooms
    } catch (error) {
      return databaseRule(error, {
        'cannot revoke current device': new HttpError(400, 'The current device cannot revoke itself'),
        'use leave_family to leave': new HttpError(400, 'You cannot remove yourself'),
        'device not found': new HttpError(404, DEVICE_NOT_FOUND),
        'member not found': new HttpError(404, MEMBER_NOT_FOUND),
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
    const roomsClosed = closeRooms(previousRooms)
    const closed = await Promise.all([
      roomsClosed,
      accessChanged({ households: [current.household_id], nurseries: () => nurseriesOf(current.household_id) }, context),
      accessEnded(current.household_id, context, previousRooms, roomsClosed).then(() => true)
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
  }>(
    `select d.id, d.display_name, legacy_member_role(m.access_role)::text as role, m.id as member_id, m.display_name as member_name,
            m.access_role::text as access_role, m.access_expires_at, d.last_seen_at, d.revoked_at,
            case when exists (select 1 from member_nurseries s where s.member_id = m.id) then array(
              select n.display_name from monitors n where n.id in (select member_nursery_ids(m.id)) order by n.sort_order, n.created_at
            ) end as nursery_names
       from devices d
       join members m on m.id = d.member_id and m.removed_at is null
      where d.household_id = $1 and d.kind = 'member' and d.revoked_at is null
      order by d.created_at`,
    [current.household_id]
  )

  const waiting = await waitingRequests(current.household_id, actor)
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
      // The legacy role shows an admin as 'owner', so the client can't tell
      // whom it may revoke. Mirrors revoke_monitor_device.
      canRevoke: device.id !== current.id && !device.revoked_at
        && can(actor, 'device.revoke', { memberId: device.member_id, role: device.access_role }),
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
