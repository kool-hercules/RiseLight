import { endpoint, HttpError, json, only, readJson, routeId } from './_lib/http'
import { query } from './_lib/db'
import { authenticate, enforceRateLimit, isUuid, roomService, validName } from './_lib/server'
import { accessibleNurseries } from './_lib/nurseries'
import { can } from './_lib/permissions'
import { deviceIdFromIdentity } from '../../utils/monitorIdentity'
import { NURSERY_NAME_TAKEN, NURSERY_NOT_FOUND } from '../../types/monitor'

// GET  /nurseries      the rooms this device may watch (a nursery device: its own)
// POST /nurseries/:id  { displayName } renames one (owner or admin)
export default endpoint(async request => {
  only(request, ['GET', 'POST'])

  if (request.method === 'POST') {
    const { device, member } = await authenticate(request, 'nursery.manage')
    const nurseryId = routeId(request, 'nurseries')
    if (!isUuid(nurseryId)) throw new HttpError(400, 'Nursery ID required')
    const displayName = validName((await readJson<{ displayName?: string }>(request)).displayName)
    await enforceRateLimit(`nursery-rename:${device.id}`, 30, 3600)
    // Two rooms with one name would defeat every label and alert that says
    // which room is live, so names are unique within a family.
    const [row] = await query<{ found: boolean; renamed: boolean }>(
      `with target as (
         select id, display_name from monitors where id = $1 and household_id = $2 and removed_at is null
       ), renamed as (
         update monitors n set display_name = $3
           from target
          where n.id = target.id
            and not exists (
              select 1 from monitors other
               where other.household_id = $2 and other.removed_at is null and other.id <> target.id
                 and lower(other.display_name) = lower($3)
            )
         returning n.id, target.display_name as previous_name
       ), logged as (
         insert into family_events (household_id, actor_member_id, actor_device_id, kind, detail)
         select $2, $4, $5, 'nursery_renamed', jsonb_build_object('nurseryId', id, 'from', previous_name, 'to', $3::text)
           from renamed
       )
       select exists (select 1 from target) as found, exists (select 1 from renamed) as renamed`,
      [nurseryId, device.household_id, displayName, member?.id ?? null, device.id]
    )
    if (!row.found) throw new HttpError(404, NURSERY_NOT_FOUND)
    if (!row.renamed) throw new HttpError(409, NURSERY_NAME_TAKEN)
    return json({ nursery: { id: nurseryId, displayName } })
  }

  const auth = await authenticate(request)
  const [nurseries, cameras] = await Promise.all([
    accessibleNurseries(auth),
    query<{ id: string; monitor_id: string }>(
      `select id, monitor_id from devices where household_id = $1 and kind = 'nursery' and revoked_at is null`,
      [auth.device.household_id]
    )
  ])
  const cameraOf = new Map(cameras.map(camera => [camera.monitor_id, camera.id]))
  // Best effort: null means unknown, never "off".
  const online = await Promise.all(nurseries.map(async nursery => {
    try {
      const participants = await roomService().listParticipants(nursery.room_name)
      return participants.some(participant => deviceIdFromIdentity(participant.identity) === cameraOf.get(nursery.id))
    } catch {
      return null
    }
  }))

  return json({
    familyName: auth.household.display_name,
    homeNurseryId: auth.device.monitor_id,
    canManage: can(auth.actor, 'nursery.manage'),
    nurseries: nurseries.map((nursery, index) => ({ id: nursery.id, displayName: nursery.display_name, online: online[index] }))
  })
})
