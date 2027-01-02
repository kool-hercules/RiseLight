import { endpoint, HttpError, json, only, readJson, routeId } from './_lib/http'
import { query, transaction } from './_lib/db'
import { closeRooms, tellNursery } from './_lib/rooms'
import { authenticate, databaseRule, enforceRateLimit, isUuid, validName, type AuthContext } from './_lib/server'
import { accessChanged, idleService, wakeNursery } from './_lib/connection'
import { familyChanges, settledMark } from './_lib/familyMark'
import { isHomeOnly } from './_lib/liveKitAccess'
import { accessibleNurseries, requireNursery } from './_lib/nurseries'
import { can } from './_lib/permissions'
import { answerFromPass, nurseriesPass } from './_lib/nurseryPass'
import { lookAtNurseries, nurseryPresence } from './_lib/presence'
import { controlIsOn } from './_lib/roomControl'
import { accountOf, newConnections } from './_lib/accountNotices'
import { providersFor } from './_lib/signIn'
import { newAdditions } from './_lib/additions'
import { ME, nurseryFrom, nurseryWait, unlessWaiting } from './_lib/newDevices'
import { DEFAULT_NURSERY_NAME } from '../../utils/nurseryNames'
import { LAST_NURSERY, NURSERY_NAME_TAKEN, NURSERY_NOT_FOUND, type IdentifiedNursery, type NurseryList, type RemovedNursery } from '../../types/monitor'

/**
 * A nursery device names its own room: whoever stands at it can already pair
 * and remove phones there. rename_nursery() (0004) is for members only, so this
 * is its nursery twin. The family is locked in a statement of its own: the next
 * one then sees a name another device took while this one waited.
 *
 * `ifUnnamed` is the device naming itself. It never replaces a name somebody
 * chose, "Nursery" included, nor names a room this device was moved into.
 */
const renameOwn = async ({ device }: AuthContext, displayName: string, ifUnnamed: boolean): Promise<string> => {
  const [, [nursery]] = await transaction([
    ['select 1 from households where id = $1 and deleted_at is null for update', [device.household_id]],
    [`with own as materialized (
       select n.id, n.display_name,
              exists (
                select 1 from monitors other
                 where other.household_id = n.household_id and other.removed_at is null and other.id <> n.id
                   and lower(other.display_name) = lower($3)
              ) as taken,
              $4::boolean and (n.display_name <> $5 or exists (
                select 1 from family_events e
                 where e.kind in ('nursery_renamed', 'nursery_added', 'nursery_replaced') and e.detail->>'nurseryId' = n.id::text
              )) as kept
         from devices d
         join households h on h.id = d.household_id and h.deleted_at is null
         join monitors n on n.id = d.monitor_id and n.household_id = d.household_id and n.removed_at is null
        where d.id = $1 and d.household_id = $2 and d.kind = 'nursery' and d.revoked_at is null
     ), renamed as (
       update monitors n set display_name = $3 from own where n.id = own.id and not own.taken and not own.kept returning n.id
     ), logged as (
       insert into family_events (household_id, actor_device_id, kind, detail)
       select $2, $1, 'nursery_renamed', jsonb_build_object('nurseryId', own.id, 'from', own.display_name, 'to', $3::text)
         from own join renamed on renamed.id = own.id
     )
     select display_name, taken, kept from own`,
    [device.id, device.household_id, displayName, ifUnnamed, DEFAULT_NURSERY_NAME]]
  ]) as [unknown, { display_name: string; taken: boolean; kept: boolean }[]]
  if (!nursery) throw new HttpError(404, NURSERY_NOT_FOUND)
  if (nursery.kept) return nursery.display_name
  if (nursery.taken) throw new HttpError(409, NURSERY_NAME_TAKEN)
  return displayName
}

/** How long an iPad that is out of LiveKit gets to come back and show its name. */
const RETURN_LIMIT_MS = 8_000
const LOOK_AGAIN_MS = 500

/** "Which iPad is this?": its device shows its name large for a moment. */
const identify = async (auth: AuthContext, nurseryId: string): Promise<IdentifiedNursery> => {
  await enforceRateLimit(`nursery-identify:${auth.device.id}`, 20, 300)
  const nursery = await requireNursery(auth, nurseryId)
  // Only LiveKit carries this word to an iPad.
  if (isHomeOnly(auth.device.household_id)) return { shown: false, reason: 'unknown' }
  const look = async () => (await nurseryPresence(auth.device.household_id, [nursery])).get(nursery.id)
  let presence = await look()
  if (presence?.asleep) {
    await wakeNursery(auth.device.household_id, nursery.id)
    const until = Date.now() + RETURN_LIMIT_MS
    do {
      await new Promise(resolve => { setTimeout(resolve, LOOK_AGAIN_MS) })
      presence = await look()
    } while ((presence?.asleep || presence?.returning || presence?.arriving) && Date.now() < until)
    if (presence?.asleep) return { shown: false, reason: 'unknown' }
  }
  if (!presence || presence.online === null) return { shown: false, reason: 'unknown' }
  if (!presence.online) return { shown: false, reason: 'off' }
  // Every page that can show its name also says how its camera is.
  if (presence.arriving || presence.returning) return { shown: false, reason: 'unknown' }
  if (!presence.capture) return { shown: false, reason: 'old' }
  return await tellNursery(nursery.room_name, { displayName: nursery.display_name, identify: crypto.randomUUID() })
    ? { shown: true }
    : { shown: false, reason: 'unknown' }
}

/** The nurseries a new phone has to wait for before it may remove them, and until when. The list must never fail for it: removing checks again. */
const removableFrom = async ({ device, actor }: AuthContext): Promise<Map<string, string>> => {
  if (!can(actor, 'nursery.manage')) return new Map()
  try {
    const rows = await query<{ id: string; removable_from: string }>(
      `with ${ME()} select * from (select n.id, ${nurseryFrom('n')} as removable_from
         from me join monitors n on n.household_id = me.household_id and n.removed_at is null where me.until is not null) w
        where removable_from is not null`, [device.id])
    return new Map(rows.map(row => [row.id, row.removable_from]))
  } catch (error) {
    console.error('Reading what a new phone waits for failed', error instanceof Error ? error.message : 'Unknown error')
    return new Map()
  }
}

// GET    /nurseries      the rooms this device may watch (a nursery device: its own).
//                        With the pass from the last answer, only whether their iPads are on
// POST   /nurseries/:id  { displayName } renames one (owner or admin; a nursery device: its own)
//                        { displayName, ifUnnamed: true } from a nursery device naming itself
//                        { identify: true } makes its device show its name (anyone who may watch it)
// DELETE /nurseries/:id  removes one, with its device's access (owner or admin)
export default endpoint(async (request, context) => {
  only(request, ['GET', 'POST', 'DELETE'])

  if (request.method === 'POST') {
    const auth = await authenticate(request)
    const nurseryId = routeId(request, 'nurseries')
    if (!isUuid(nurseryId)) throw new HttpError(400, 'Nursery ID required')
    const body = await readJson<{ displayName?: string; ifUnnamed?: unknown; identify?: unknown }>(request)
    if (body.identify === true) return json(await identify(auth, nurseryId))

    const own = auth.device.kind === 'nursery' && auth.device.monitor_id === nurseryId.toLowerCase()
    if (!own && !can(auth.actor, 'nursery.manage')) throw new HttpError(403, 'This device cannot perform that action')
    let displayName = validName(body.displayName)
    await enforceRateLimit(`nursery-rename:${auth.device.id}`, 30, 3600)
    await familyChanges(auth.device.household_id, context)
    if (own) {
      displayName = await renameOwn(auth, displayName, body.ifUnnamed === true)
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
    const homeOnly = isHomeOnly(auth.device.household_id)
    const told = nursery && !homeOnly && await tellNursery(nursery.room_name, { displayName })
    // An iPad out of LiveKit hears its name when it comes back, or asks us again.
    if (nursery && !told && !own && (homeOnly || await idleService(auth.device.household_id))) await wakeNursery(auth.device.household_id, nursery.id, context)
    return json({ nursery: { id: nurseryId, displayName } })
  }

  if (request.method === 'DELETE') {
    const { device } = await authenticate(request, 'nursery.manage')
    const nurseryId = routeId(request, 'nurseries')
    if (!isUuid(nurseryId)) throw new HttpError(400, 'Nursery ID required')
    await enforceRateLimit(`nursery-remove:${device.id}`, 30, 3600)
    await familyChanges(device.household_id, context)
    let result: { nurseryName: string; previousRooms: string[] }
    try {
      [{ result }] = await unlessWaiting<{ result: typeof result }>(nurseryWait(device.id, nurseryId), ['select remove_nursery($1, $2) as result', [device.id, nurseryId]])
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
      closeRooms(result.previousRooms, context),
      accessChanged({ households: [device.household_id], nurseries: [nurseryId] }, context)
    ])
    return json({
      removed: { id: nurseryId, displayName: result.nurseryName },
      disconnected: closed.every(Boolean)
    } satisfies RemovedNursery)
  }

  const at = Date.now()
  const known = await answerFromPass(request, context)
  if ('answer' in known) return json(known.answer)

  const auth = await authenticate(request)
  const [mark, nurseries] = await Promise.all([settledMark(auth.device.household_id, context), accessibleNurseries(auth)])
  const [{ rooms, presence }, [connections, additions], account, waits] = await Promise.all([
    lookAtNurseries(auth.device.household_id, nurseries, known.seen),
    newAdditions(auth).then(async additions => {
      const connections = await newConnections(auth)
      const sent = connections?.map(({ id }) => id)
      return [connections, additions?.map(({ listedIn, ...addition }) => {
        const named = listedIn?.filter(id => sent?.includes(id))
        return named?.length ? { ...addition, listedIn: named } : addition
      })] as const
    }),
    accountOf(auth, providersFor(request)),
    removableFrom(auth)
  ])

  return json({
    familyName: auth.household.display_name,
    // Null once it was removed, or is no longer theirs to watch.
    homeNurseryId: nurseries.find(nursery => nursery.home)?.id ?? null,
    canManage: can(auth.actor, 'nursery.manage'),
    ...(controlIsOn(auth.device.household_id) && can(auth.actor, 'room.control') && { canControl: true }),
    ...(isHomeOnly(auth.device.household_id) && { homeOnly: true }),
    ...account,
    ...(connections?.length && { newConnections: connections }),
    ...(additions?.length && { newAdditions: additions }),
    // A duration, because the phone's clock may be wrong. Never 0: it would ask again at once.
    accessEndsInSeconds: auth.member?.access_expires_at
      ? Math.max(1, Math.ceil((Date.parse(auth.member.access_expires_at) - Date.now()) / 1000))
      : null,
    nurseries: nurseries.map(nursery => ({
      id: nursery.id,
      displayName: nursery.display_name,
      ...(waits.has(nursery.id) && { removableFrom: waits.get(nursery.id) }),
      ...(presence.get(nursery.id) ?? { online: null, lastSeenAt: null, capture: null })
    })),
    // A notice that couldn't be read is asked for again at the next look.
    pass: nurseriesPass(request, auth, connections && additions ? mark : null, rooms, Object.fromEntries(presence), at)
  } satisfies NurseryList)
})
