import { clientIp, endpoint, HttpError, json, only, readJson } from './_lib/http'
import { query } from './_lib/db'
import { familyChanges } from './_lib/familyMark'
import { authenticate, credentialHash, databaseRule, enforceRateLimit, isSecret, isUuid, validName, type AuthContext } from './_lib/server'
import { can, type MemberRole } from './_lib/permissions'
import { completionHash } from './_lib/signIn'
import { ownAccountWait, unlessWaiting } from './_lib/newDevices'
import type { AccountConnected, MonitorDeviceRole, SignedIn } from '../../types/monitor'

const NOT_FOUND = new HttpError(410, 'That sign-in ran out. Please sign in again.', { reason: 'expired' })

/** The person of this family who has the account already, but may do or see less. */
const connectedWithLess = async ({ device, actor }: AuthContext, secretHash: string): Promise<HttpError> => {
  const [entry] = await query<{ id: string; name: string; access_role: MemberRole }>(
    `select m.id, m.display_name as name, m.access_role::text as access_role
       from account_sign_ins s
       join account_identities i on i.provider = s.provider and i.subject = s.subject
       join members m on m.account_id = i.account_id and m.removed_at is null
      where s.device_secret_hash = $1 and s.connecting_device_id = $2 and m.household_id = $3`,
    [secretHash, device.id, device.household_id]
  )
  if (!entry) return NOT_FOUND
  return new HttpError(409, `That account is connected to ${entry.name}, who has less access than this device. Disconnect it there first.`, {
    reason: 'connected_with_less',
    entry: {
      memberId: entry.id, name: entry.name, accessRole: entry.access_role,
      // Here and now; the same sign-in can then be finished.
      canDisconnect: can(actor, 'device.revoke', { memberId: entry.id, role: entry.access_role })
    }
  })
}

interface Body { deviceSecret?: unknown; completion?: unknown; deviceName?: unknown; householdId?: unknown; confirmMemberId?: unknown }

// POST /account-sign-in/finish   { deviceSecret, completion }
//      with { deviceName, householdId? } links this device to the account's person
//      with a device's credential, and { confirmMemberId? }, connects the account
export default endpoint(async (request, context) => {
  only(request, ['POST'])
  const body = await readJson<Body>(request)
  if (!isSecret(body.deviceSecret) || !isSecret(body.completion)) throw new HttpError(400, 'A finished sign-in is required')
  for (const id of [body.householdId, body.confirmMemberId]) {
    if (id !== undefined && !isUuid(id)) throw new HttpError(400, 'That choice is not valid')
  }
  await enforceRateLimit(`sign-in-finish:${clientIp(request, context)}`, 60)
  const secretHash = credentialHash(body.deviceSecret)
  const proof = completionHash(body.completion)

  if (request.headers.has('authorization')) {
    const auth = await authenticate(request)
    await familyChanges(auth.device.household_id, context)
    try {
      const [{ result }] = await unlessWaiting<{ result: AccountConnected }>(ownAccountWait(auth.device.id),
        ['select connect_account($1, $2, $3, $4) as result', [auth.device.id, secretHash, proof, body.confirmMemberId ?? null]])
      return json(result)
    } catch (error) {
      if (error instanceof Error && error.message.includes('connected entry has less access')) throw await connectedWithLess(auth, secretHash)
      return databaseRule(error, {
        'sign-in not found': NOT_FOUND,
        'another account is connected': new HttpError(409, 'Another account is connected to you already. Disconnect it first.', { reason: 'another_account' }),
        'not authorized': new HttpError(403, 'This device cannot connect an account')
      })
    }
  }

  type Result =
    | { status: 'signed_in'; deviceId: string; householdId: string; monitorId: string; displayName: string; role: MonitorDeviceRole; memberName: string }
    | Exclude<SignedIn, { status: 'signed_in' }>
  let result: Result
  try {
    [{ result }] = await query<{ result: Result }>(
      'select complete_sign_in($1, $2, $3, $4) as result', [secretHash, proof, validName(body.deviceName), body.householdId ?? null])
  } catch (error) {
    return databaseRule(error, { 'sign-in not found': NOT_FOUND })
  }
  if (result.status !== 'signed_in') return json(result satisfies SignedIn)
  // Only now is it known which family: others may see this device in a notice.
  await familyChanges(result.householdId, context)
  const { deviceId, role, monitorId, householdId, displayName, memberName } = result
  return json({
    status: 'signed_in',
    memberName,
    credential: { deviceId, secret: body.deviceSecret, role, monitorId, householdId, displayName }
  } satisfies SignedIn)
})
