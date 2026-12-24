import { endpoint, HttpError, json, only, readJson, routeId } from './_lib/http'
import { query } from './_lib/db'
import { closeRooms, tellNursery } from './_lib/rooms'
import { authenticate, databaseRule, enforceRateLimit, isUuid, validName, type AuthContext } from './_lib/server'
import { accessibleNurseries, requireNursery } from './_lib/nurseries'
import { can } from './_lib/permissions'
import { nurseryPresence } from './_lib/presence'
import { LAST_NURSERY, NURSERY_NAME_TAKEN, NURSERY_NOT_FOUND, type IdentifiedNursery, type RemovedNursery } from '../../types/monitor'

/**
 * A nursery device names its own room: whoever stands at it can already pair
 * and remove phones there. rename_nursery() (0004) is for members only, so this
 * is its nursery twin, household locked first like every family function.
 * False when another nursery in the family has the name.
 */
const renameOwn = async ({ device }: AuthContext, displayName: string): Promise<boolean> => {
  const renamed = await query<{ id: string }>(
    `with family as materialized (
       select id from households where id = $2 and deleted_at is null for update
     ), previous as (
       select n.id, n.display_name from monitors n join family on family.id = n.household_id
        where n.removed_at is null
          and n.id = (select d.monitor_id from devices d where d.id = $1 and d.kind = 'nursery' and d.revoked_at is null)
          and not exists (
            select 1 from monitors other
             where other.household_id = n.household_id and other.removed_at is null and other.id <> n.id
               and lower(other.display_name) = lower($3)
          )
     ), logged as (
       insert into family_events (household_id, actor_device_id, kind, detail)
       select $2, $1, 'nursery_renamed', jsonb_build_object('nurseryId', id, 'from', display_name, 'to', $3::text) from previous
     )
     update monitors n set display_name = $3 from previous where n.id = previous.id returning n.id`,
    [device.id, device.household_id, displayName]
  )
  return renamed.length > 0
}

/** "Which iPad is this?": its device shows its name large for a moment. */
const identify = async (auth: AuthContext, nurseryId: string): Promise<Response> => {
  await enforceRateLimit(`nursery-identify:${auth.device.id}`, 20, 300)
  const nursery = await requireNursery(auth, nurseryId)
  const online = (await nurseryPresence(auth.device.household_id, [nursery])).get(nursery.id)?.online
  const shown = online !== false && await tellNursery(nursery.room_name, { displayName: nursery.display_name, identify: crypto.randomUUID() })
  return json({ shown } satisfies IdentifiedNursery)
}

// GET    /nurseries      the rooms this device may watch (a nursery device: its own)
// POST   /nurseries/:id  { displayName } renames one (owner or admin; a nursery device: its own)
//                        { identify: true } makes its device show its name (anyone who may watch it)
// DELETE /nurseries/:id  removes one, with its device's access (owner or admin)
export default endpoint(async request => {
  only(request, ['GET', 'POST', 'DELETE'])

  if (request.method === 'POST') {
    const auth = await authenticate(request)
    const nurseryId = routeId(request, 'nurseries')
    if (!isUuid(nurseryId)) throw new HttpError(400, 'Nursery ID required')
    const body = await readJson<{ displayName?: string; identify?: unknown }>(request)
    if (body.identify === true) return identify(auth, nurseryId)

    const own = auth.device.kind === 'nursery' && auth.device.monitor_id === nurseryId.toLowerCase()
    if (!own && !can(auth.actor, 'nursery.manage')) throw new HttpError(403, 'This device cannot perform that action')
    const displayName = validName(body.displayName)
    await enforceRateLimit(`nursery-rename:${auth.device.id}`, 30, 3600)
    if (own) {
      if (!await renameOwn(auth, displayName)) throw new HttpError(409, NURSERY_NAME_TAKEN)
    } else {
      try {
        await query('select rename_nursery($1, $2, $3)', [auth.device.id, nurseryId, displayName])
      } catch (error) {
        return databaseRule(error, {
          'nursery not found': new HttpError(404, NURSERY_NOT_FOUND),
          'nursery name taken': new HttpError(409, NURSERY_NAME_TAKEN),
          'not authorized': new HttpError(403, 'This device cannot perform that action')
        })
      }
    }
    // The device and anyone watching hear it now. If this fails, they get the
    // name with their next connection or list.
    const nursery = (await accessibleNurseries(auth)).find(item => item.id === nurseryId.toLowerCase())
    if (nursery) await tellNursery(nursery.room_name, { displayName })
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
    return json({
      removed: { id: nurseryId, displayName: result.nurseryName },
      disconnected: await closeRooms(result.previousRooms)
    } satisfies RemovedNursery)
  }

  const auth = await authenticate(request)
  const nurseries = await accessibleNurseries(auth)
  const presence = await nurseryPresence(auth.device.household_id, nurseries)

  return json({
    familyName: auth.household.display_name,
    // Null once it was removed, or is no longer theirs to watch.
    homeNurseryId: nurseries.find(nursery => nursery.home)?.id ?? null,
    canManage: can(auth.actor, 'nursery.manage'),
    nurseries: nurseries.map(nursery => ({
      id: nursery.id,
      displayName: nursery.display_name,
      ...(presence.get(nursery.id) ?? { online: null, lastSeenAt: null })
    }))
  })
})
