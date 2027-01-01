import type { Context } from '@netlify/functions'
import { endpoint, HttpError, json, only, readJson } from './_lib/http'
import { query } from './_lib/db'
import { noteAddition } from './_lib/additions'
import { ME, ownAccountWait, personWait, phoneFrom, unlessWaiting } from './_lib/newDevices'
import { confirmConnection, undoConnection } from './_lib/accountNotices'
import { accessChanged, nurseriesOf, sendAccess } from './_lib/connection'
import { accessEnded } from './_lib/notices'
import { familyChanges } from './_lib/familyMark'
import { accessibleNurseries } from './_lib/nurseries'
import { before, closeRooms, PRESENCE_LIMIT_MS } from './_lib/rooms'
import { authenticate, databaseRule, enforceRateLimit, isUuid, roomService, type AuthContext } from './_lib/server'
import { can } from './_lib/permissions'
import { forgettingSignInsOf, providersFor } from './_lib/signIn'
import { MEDIA_PURPOSES, mediaIdentity } from '../../utils/monitorIdentity'
import type { AccountState, SignInProvider, UndoneConnection } from '../../types/monitor'

const RULES = {
  'member not found': new HttpError(404, 'Family member not found'),
  'no account connected': new HttpError(409, 'No account is connected', { reason: 'not_connected' }),
  'not authorized': new HttpError(403, 'This device cannot do that')
}

const stateOf = async ({ device, actor }: AuthContext, providers: SignInProvider[]): Promise<AccountState> => {
  // Nothing about other families: having this phone is no proof of the account.
  const [[connected], devices] = await Promise.all([
    query<{ provider: SignInProvider; since: string }>(
      `select i.provider, coalesce(
                (select max(e.at) from family_events e
                  where e.household_id = m.household_id and e.subject_member_id = m.id and e.kind = 'account_connected'), i.created_at) as since
         from members m join account_identities i on i.account_id = m.account_id
        where m.id = $1`,
      [device.member_id]
    ),
    query<{ id: string; display_name: string; last_seen_at: string | null; removable_from: string | null }>(
      `with ${ME()} select d.id, d.display_name, d.last_seen_at, ${phoneFrom('d', 'm')} as removable_from
         from me join members m on m.id = me.member_id join devices d on d.member_id = m.id and d.revoked_at is null order by d.created_at`, [device.id]
    )
  ])
  return {
    providers: can(actor, 'invite.own_device') ? providers : [],
    connected: connected ?? null,
    devices: devices.map(({ id, display_name, last_seen_at, removable_from }) => ({
      id, displayName: display_name, lastSeenAt: last_seen_at, current: id === device.id, ...(removable_from && { removableFrom: removable_from })
    }))
  }
}

/** Ends this device's access and no other's: everyone else keeps watching. */
const signOut = async (auth: AuthContext, context: Context): Promise<void> => {
  // Before its access goes, and with it the list.
  const rooms = await accessibleNurseries(auth)
  await query('select sign_out_device($1)', [auth.device.id])
  const deadline = Date.now() + PRESENCE_LIMIT_MS
  const identities = [auth.device.id, ...MEDIA_PURPOSES.map(purpose => mediaIdentity(auth.device.id, purpose))]
  // It leaves by itself too. If neither works, expire-sitters.ts finds it.
  await Promise.all([
    ...rooms.flatMap(({ room_name }) => identities.map(identity =>
      before(deadline, roomService().removeParticipant(room_name, identity)).catch(() => undefined))),
    sendAccess(auth.device.household_id).catch(() => undefined),
    accessEnded(auth.device.household_id, context)
  ])
}

const refusal = (why: 'not found' | 'not authorized' | 'came in with it'): HttpError => why === 'came in with it'
  ? new HttpError(403, 'This device came in with that account. Answer it on another one.', { reason: 'came_in_with_it' })
  : RULES[why === 'not found' ? 'member not found' : why]

const undo = async (auth: AuthContext, eventId: number, nurseryIds: string[], context: Context): Promise<UndoneConnection> => {
  const undone = await undoConnection(auth, eventId, nurseryIds)
  if (typeof undone === 'string') throw refusal(undone)
  const { previousRooms, removedNurseryIds, ...left } = undone
  const household = auth.device.household_id
  const closed = await Promise.all([
    closeRooms(previousRooms, context),
    previousRooms.length ? accessChanged({
      households: [household], nurseries: async () => [...await nurseriesOf(household), ...removedNurseryIds]
    }, context) : true,
    accessEnded(household, context).then(() => true)
  ])
  return { disconnected: closed.every(Boolean), ...left }
}

// GET  /account   what is connected to this device's person
// POST /account   { action: 'sign_out' }                 this device only
//                 { action: 'disconnect', memberId? }    theirs, or of someone they manage; devices stay linked.
//                                                        The account is deleted with it unless another family uses it
//                 { action: 'undo', connectionId, nurseryIds? }
//                                                        from the notice: out with whoever came in through it, and
//                                                        with those of the nursery devices that are chosen
//                 { action: 'confirm', connectionId }    from the notice: that was me, don't tell me again
//                 { action: 'noted', additionId }        the same for a phone or nursery device that was added
export default endpoint(async (request, context) => {
  only(request, ['GET', 'POST'])
  const auth = await authenticate(request)
  if (request.method === 'GET') return json(await stateOf(auth, providersFor(request)))

  const body = await readJson<{ action?: unknown; memberId?: unknown; connectionId?: unknown; additionId?: unknown; nurseryIds?: unknown }>(request)
  await enforceRateLimit(`account:${auth.device.id}`, 30)
  // Each of these ends somebody's access, or changes a notice others see.
  await familyChanges(auth.device.household_id, context)
  try {
    switch (body.action) {
      case 'sign_out':
        if (auth.device.kind !== 'member') throw RULES['not authorized']
        await signOut(auth, context)
        return json({ done: true })
      case 'disconnect': {
        const memberId = body.memberId ?? auth.device.member_id
        if (!isUuid(memberId)) throw new HttpError(400, 'Member ID required')
        const wait = memberId === auth.device.member_id ? ownAccountWait(auth.device.id) : personWait(auth.device.id, memberId)
        const [{ result }] = await unlessWaiting<{ result: { accountDeleted: boolean | null } }>(wait, [
          `${forgettingSignInsOf('$2::uuid')} select disconnect_account($1, $2) as result`, [auth.device.id, memberId]])
        await accessEnded(auth.device.household_id, context)
        return json({ done: true, ...result })
      }
      case 'undo':
        if (!Number.isSafeInteger(body.connectionId)) throw new HttpError(400, 'Connection ID required')
        if (body.nurseryIds !== undefined && !(Array.isArray(body.nurseryIds) && body.nurseryIds.length <= 50 && body.nurseryIds.every(isUuid))) {
          throw new HttpError(400, 'Nursery device IDs required')
        }
        return json({ done: true, ...await undo(auth, body.connectionId as number, (body.nurseryIds as string[] | undefined) ?? [], context) })
      case 'confirm': {
        if (!Number.isSafeInteger(body.connectionId)) throw new HttpError(400, 'Connection ID required')
        const refused = await confirmConnection(auth, body.connectionId as number)
        if (refused) throw refusal(refused)
        return json({ done: true })
      }
      case 'noted':
        if (!Number.isSafeInteger(body.additionId)) throw new HttpError(400, 'Addition ID required')
        await noteAddition(auth, body.additionId as number)
        return json({ done: true })
    }
  } catch (error) {
    if (error instanceof HttpError) throw error
    return databaseRule(error, RULES)
  }
  throw new HttpError(400, 'Unknown action')
})
