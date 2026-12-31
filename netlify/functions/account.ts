import type { Context } from '@netlify/functions'
import { endpoint, HttpError, json, only, readJson } from './_lib/http'
import { query, transaction } from './_lib/db'
import { accessChanged, nurseriesOf, sendAccess } from './_lib/connection'
import { accessibleNurseries } from './_lib/nurseries'
import { before, closeRooms, PRESENCE_LIMIT_MS } from './_lib/rooms'
import { authenticate, databaseRule, enforceRateLimit, isUuid, roomService, type AuthContext } from './_lib/server'
import { can } from './_lib/permissions'
import { forgettingSignInsOf, providersFor } from './_lib/signIn'
import { MEDIA_PURPOSES, mediaIdentity } from '../../utils/monitorIdentity'
import type { AccountState, SignInProvider } from '../../types/monitor'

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
    query<{ id: string; display_name: string; last_seen_at: string | null }>(
      'select id, display_name, last_seen_at from devices where member_id = $1 and revoked_at is null order by created_at', [device.member_id]
    )
  ])
  return {
    providers: can(actor, 'invite.own_device') ? providers : [],
    connected: connected ?? null,
    devices: devices.map(({ id, display_name, last_seen_at }) => ({
      id, displayName: display_name, lastSeenAt: last_seen_at, current: id === device.id
    }))
  }
}

/** Ends this device's access and no other's: everyone else keeps watching. */
const signOut = async (auth: AuthContext): Promise<void> => {
  // Before its access goes, and with it the list.
  const rooms = await accessibleNurseries(auth)
  await query('select sign_out_device($1)', [auth.device.id])
  const deadline = Date.now() + PRESENCE_LIMIT_MS
  const identities = [auth.device.id, ...MEDIA_PURPOSES.map(purpose => mediaIdentity(auth.device.id, purpose))]
  // It leaves by itself too. If neither works, expire-sitters.ts finds it.
  await Promise.all([
    ...rooms.flatMap(({ room_name }) => identities.map(identity =>
      before(deadline, roomService().removeParticipant(room_name, identity)).catch(() => undefined))),
    sendAccess(auth.device.household_id).catch(() => undefined)
  ])
}

/**
 * "That wasn't me": disconnects the account, and revokes the devices that came
 * in through it since. Both or neither, under the family's lock, so that no
 * further device gets in between.
 */
const undoConnection = async ({ device }: AuthContext, eventId: number, context: Context): Promise<boolean> => {
  const [event] = await query<{ member_id: string }>(
    `select subject_member_id as member_id from family_events
      where id = $1 and household_id = $2 and kind = 'account_connected' and subject_member_id is not null`,
    [eventId, device.household_id]
  )
  if (!event) throw RULES['member not found']
  const [, revoked] = await transaction([
    ['select lock_family_actor($1)', [device.id]],
    [`select revoke_device($1, d.id) as result from devices d
       where d.member_id = $2 and d.revoked_at is null and d.id <> $1
         and exists (select 1 from family_events e
                      where e.id > $3 and e.subject_device_id = d.id and e.subject_member_id = $2
                        and e.kind in ('device_signed_in', 'entries_merged'))`,
    [device.id, event.member_id, eventId]],
    // Last: it also ends someone who has no device left.
    [`${forgettingSignInsOf('$2::uuid')} select disconnect_account($1, $2)`, [device.id, event.member_id]]
  ]) as [unknown, { result: { previousRooms: string[] } }[], unknown]
  if (!revoked.length) return true
  const closed = await Promise.all([
    closeRooms(revoked.flatMap(({ result }) => result.previousRooms)),
    accessChanged({ households: [device.household_id], nurseries: () => nurseriesOf(device.household_id) }, context)
  ])
  return closed.every(Boolean)
}

// GET  /account   what is connected to this device's person
// POST /account   { action: 'sign_out' }                 this device only
//                 { action: 'disconnect', memberId? }    theirs, or of someone they manage; devices stay linked.
//                                                        The account is deleted with it unless another family uses it
//                 { action: 'undo', connectionId }       from the notice: also revokes devices that came in through it
export default endpoint(async (request, context) => {
  only(request, ['GET', 'POST'])
  const auth = await authenticate(request)
  if (request.method === 'GET') return json(await stateOf(auth, providersFor(request)))

  const body = await readJson<{ action?: unknown; memberId?: unknown; connectionId?: unknown }>(request)
  await enforceRateLimit(`account:${auth.device.id}`, 30)
  try {
    switch (body.action) {
      case 'sign_out':
        if (auth.device.kind !== 'member') throw RULES['not authorized']
        await signOut(auth)
        return json({ done: true })
      case 'disconnect': {
        const memberId = body.memberId ?? auth.device.member_id
        if (!isUuid(memberId)) throw new HttpError(400, 'Member ID required')
        const [{ result }] = await query<{ result: { accountDeleted: boolean | null } }>(
          `${forgettingSignInsOf('$2::uuid')} select disconnect_account($1, $2) as result`, [auth.device.id, memberId])
        return json({ done: true, ...result })
      }
      case 'undo':
        if (!Number.isSafeInteger(body.connectionId)) throw new HttpError(400, 'Connection ID required')
        return json({ done: true, disconnected: await undoConnection(auth, body.connectionId as number, context) })
    }
  } catch (error) {
    if (error instanceof HttpError) throw error
    return databaseRule(error, RULES)
  }
  throw new HttpError(400, 'Unknown action')
})
