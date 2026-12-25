import { endpoint, HttpError, json, only, readJson, routeId } from './_lib/http'
import { query } from './_lib/db'
import { before, closeRooms, PRESENCE_LIMIT_MS } from './_lib/rooms'
import { authenticate, databaseRule, enforceRateLimit, isUuid, roomService, validName } from './_lib/server'
import { accessChanged } from './_lib/connection'
import { accessibleNurseries } from './_lib/nurseries'
import { can } from './_lib/permissions'
import { deviceIdFromIdentity } from '../../utils/monitorIdentity'
import { LAST_NURSERY, NURSERY_NAME_TAKEN, NURSERY_NOT_FOUND, type RemovedNursery } from '../../types/monitor'

// GET    /nurseries      the rooms this device may watch (a nursery device: its own)
// POST   /nurseries/:id  { displayName } renames one (owner or admin)
// DELETE /nurseries/:id  removes one, with its device's access (owner or admin)
export default endpoint(async (request, context) => {
  only(request, ['GET', 'POST', 'DELETE'])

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

  if (request.method === 'DELETE') {
    const { device } = await authenticate(request, 'nursery.manage')
    const nurseryId = routeId(request, 'nurseries')
    if (!isUuid(nurseryId)) throw new HttpError(400, 'Nursery ID required')
    await enforceRateLimit(`nursery-remove:${device.id}`, 30, 3600)
    let result: { nurseryName: string; previousRooms: string[] }
    try {
      [{ result }] = await query<{ result: typeof result }>('select remove_nursery($1, $2) as result', [device.id, nurseryId])
    } catch (error) {
      return databaseRule(error, {
        'nursery not found': new HttpError(404, NURSERY_NOT_FOUND),
        'last nursery': new HttpError(409, LAST_NURSERY),
        'not authorized': new HttpError(403, 'This device cannot perform that action')
      })
    }
    // Everyone in the room, its device included, is only put out by closing
    // it. If that fails, say so; expire-sitters.ts keeps trying.
    const closed = await Promise.all([
      closeRooms(result.previousRooms),
      accessChanged({ households: [device.household_id], nurseries: [nurseryId] }, context)
    ])
    return json({
      removed: { id: nurseryId, displayName: result.nurseryName },
      disconnected: closed.every(Boolean)
    } satisfies RemovedNursery)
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
  // Best effort: null means unknown, never "off". One limit for all rooms.
  const deadline = Date.now() + PRESENCE_LIMIT_MS
  const online = await Promise.all(nurseries.map(async nursery => {
    try {
      const participants = await before(deadline, roomService().listParticipants(nursery.room_name))
      return participants.some(participant => deviceIdFromIdentity(participant.identity) === cameraOf.get(nursery.id))
    } catch {
      return null
    }
  }))

  return json({
    familyName: auth.household.display_name,
    // Null once it was removed, or is no longer theirs to watch.
    homeNurseryId: nurseries.find(nursery => nursery.home)?.id ?? null,
    canManage: can(auth.actor, 'nursery.manage'),
    nurseries: nurseries.map((nursery, index) => ({ id: nursery.id, displayName: nursery.display_name, online: online[index] }))
  })
})
