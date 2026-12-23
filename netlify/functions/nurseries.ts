import { endpoint, HttpError, json, only, readJson, routeId } from './_lib/http'
import { query } from './_lib/db'
import { authenticate, databaseRule, enforceRateLimit, isUuid, roomService, validName } from './_lib/server'
import { accessibleNurseries } from './_lib/nurseries'
import { can } from './_lib/permissions'
import { deviceIdFromIdentity } from '../../utils/monitorIdentity'
import { NURSERY_NAME_TAKEN, NURSERY_NOT_FOUND } from '../../types/monitor'

// GET  /nurseries      the rooms this device may watch (a nursery device: its own)
// POST /nurseries/:id  { displayName } renames one (owner or admin)
export default endpoint(async request => {
  only(request, ['GET', 'POST'])

  if (request.method === 'POST') {
    const { device } = await authenticate(request, 'nursery.manage')
    const nurseryId = routeId(request, 'nurseries')
    if (!isUuid(nurseryId)) throw new HttpError(400, 'Nursery ID required')
    const displayName = validName((await readJson<{ displayName?: string }>(request)).displayName)
    await enforceRateLimit(`nursery-rename:${device.id}`, 30, 3600)
    try {
      await query('select rename_nursery($1, $2, $3)', [device.id, nurseryId, displayName])
    } catch (error) {
      return databaseRule(error, {
        'nursery not found': new HttpError(404, NURSERY_NOT_FOUND),
        'nursery name taken': new HttpError(409, NURSERY_NAME_TAKEN),
        'not authorized': new HttpError(403, 'This device cannot perform that action')
      })
    }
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
