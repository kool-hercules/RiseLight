import { endpoint, HttpError, json, only, routeId } from './_lib/http'
import { query } from './_lib/db'
import {
  authenticate,
  databaseRule,
  isUuid,
  newRoomName,
  PAIRING_REQUEST_LIFETIME_SECONDS,
  roomService
} from './_lib/server'
import { deviceIdFromIdentity } from '../../utils/monitorIdentity'
import { DEVICE_NOT_FOUND } from '../../types/monitor'

export default endpoint(async request => {
  only(request, ['GET', 'DELETE'])
  const current = await authenticate(request, ['monitor', 'owner'])

  if (request.method === 'DELETE') {
    const targetId = routeId(request, 'family-devices')
    if (!isUuid(targetId)) throw new HttpError(400, 'Device ID required')

    let previousRoom: string
    try {
      const [row] = await query<{ result: { previousRoom: string } }>(
        'select revoke_monitor_device($1, $2, $3) as result',
        [current.id, targetId, newRoomName()]
      )
      previousRoom = row.result.previousRoom
    } catch (error) {
      return databaseRule(error, {
        'cannot revoke current device': new HttpError(400, 'The current device cannot revoke itself'),
        'device not found': new HttpError(404, DEVICE_NOT_FOUND)
      })
    }

    // The room was rotated, so closing the old one drops everyone. The
    // nursery and remaining viewers reconnect to the new room within
    // seconds; the revoked device's leftover media token only opens the
    // old, now empty room.
    try {
      await roomService().deleteRoom(previousRoom)
    } catch {
      // The room may already be closed. Revocation is already committed.
    }
    return json({ revoked: true })
  }

  const devices = await query<{
    id: string
    display_name: string
    role: string
    last_seen_at: string | null
    revoked_at: string | null
  }>(
    `select id, display_name, role::text as role, last_seen_at, revoked_at
       from devices
      where household_id = $1 and role <> 'monitor' and revoked_at is null
      order by created_at`,
    [current.household_id]
  )

  const pending = await query<{ id: string; display_name: string; fingerprint: string; status: string; created_at: string }>(
    `select id, display_name, fingerprint, status::text as status, created_at
       from pairing_requests
      where household_id = $1 and status = 'pending' and created_at > now() - make_interval(secs => $2)
      order by created_at`,
    [current.household_id, PAIRING_REQUEST_LIFETIME_SECONDS]
  )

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
      revokedAt: device.revoked_at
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
