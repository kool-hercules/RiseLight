import { endpoint, HttpError, json, only, routeId } from './_lib/http'
import { query } from './_lib/db'
import { authenticate, databaseRule, isUuid, roomService } from './_lib/server'
import { can, type MemberRole } from './_lib/permissions'
import { waitingRequests } from './_lib/invites'
import { deviceIdFromIdentity } from '../../utils/monitorIdentity'
import { DEVICE_NOT_FOUND } from '../../types/monitor'

export default endpoint(async request => {
  only(request, ['GET', 'DELETE'])
  const { device: current, actor } = await authenticate(request, 'family.view_devices')

  if (request.method === 'DELETE') {
    const targetId = routeId(request, 'family-devices')
    if (!isUuid(targetId)) throw new HttpError(400, 'Device ID required')

    let previousRooms: string[]
    try {
      // Today's semantics on the member model: see revoke_monitor_device in
      // db/migrations/0002_family_access.sql. Its third argument is kept for
      // the legacy signature and ignored; the database names the new rooms.
      const [row] = await query<{ result: { previousRoom: string | null; previousRooms: string[] } }>(
        'select revoke_monitor_device($1, $2, $3) as result',
        [current.id, targetId, null]
      )
      previousRooms = row.result.previousRooms
    } catch (error) {
      return databaseRule(error, {
        'cannot revoke current device': new HttpError(400, 'The current device cannot revoke itself'),
        'device not found': new HttpError(404, DEVICE_NOT_FOUND),
        'not authorized': new HttpError(403, 'This device cannot revoke that device')
      })
    }

    // The rooms were rotated, so closing the old ones drops everyone. The
    // nursery and remaining viewers reconnect to the new room within
    // seconds; the revoked device's leftover media token only opens the
    // old, now empty room.
    await Promise.all(previousRooms.map(async room => {
      try {
        await roomService().deleteRoom(room)
      } catch {
        // The room may already be closed. Revocation is already committed.
      }
    }))
    return json({ revoked: true })
  }

  const devices = await query<{
    id: string
    display_name: string
    role: string
    member_id: string
    access_role: MemberRole
    access_expires_at: string | null
    last_seen_at: string | null
    revoked_at: string | null
  }>(
    `select d.id, d.display_name, legacy_member_role(m.access_role)::text as role, m.id as member_id,
            m.access_role::text as access_role, m.access_expires_at, d.last_seen_at, d.revoked_at
       from devices d
       join members m on m.id = d.member_id and m.removed_at is null
      where d.household_id = $1 and d.kind = 'member' and d.revoked_at is null
      order by d.created_at`,
    [current.household_id]
  )

  const pending = await waitingRequests(current.household_id, actor)

  let onlineIds = new Set<string>()
  try {
    const participants = await roomService().listParticipants(current.room_name)
    onlineIds = new Set(participants.map(participant => deviceIdFromIdentity(participant.identity)))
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
      accessRole: device.access_role,
      accessExpiresAt: device.access_expires_at
    })),
    pending
  })
})
