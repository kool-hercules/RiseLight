import { endpoint, HttpError, json, only, routeId } from './_lib/http'
import { query } from './_lib/db'
import { authenticate, databaseRule, isUuid, roomService } from './_lib/server'
import { can, type MemberRole } from './_lib/permissions'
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
    last_seen_at: string | null
    revoked_at: string | null
  }>(
    `select d.id, d.display_name, legacy_member_role(m.access_role)::text as role, m.id as member_id,
            m.access_role::text as access_role, d.last_seen_at, d.revoked_at
       from devices d
       join members m on m.id = d.member_id and m.removed_at is null
      where d.household_id = $1 and d.kind = 'member' and d.revoked_at is null
      order by d.created_at`,
    [current.household_id]
  )

  const pending = await query<{ id: string; display_name: string; fingerprint: string; status: string; created_at: string }>(
    `select id, display_name, fingerprint, status::text as status, created_at
       from pairing_requests
      where household_id = $1 and purpose <> 'nursery_claim' and status = 'pending' and expires_at > now()
      order by created_at`,
    [current.household_id]
  )

  let onlineIds = new Set<string>()
  try {
    // A phone counts as online whichever of the family's nurseries it watches.
    const rooms = await query<{ room_name: string }>(
      'select room_name from monitors where household_id = $1 and removed_at is null',
      [current.household_id]
    )
    const present = await Promise.all(rooms.map(room => roomService().listParticipants(room.room_name).catch(() => [])))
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
        && can(actor, 'device.revoke', { memberId: device.member_id, role: device.access_role })
    })),
    pending: pending.map(item => ({
      id: item.id,
      displayName: item.display_name,
      fingerprint: item.fingerprint,
      status: item.status,
      createdAt: item.created_at
    }))
  })
})
