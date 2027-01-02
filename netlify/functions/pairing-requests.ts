import { endpoint, HttpError, json, only, readJson, routeId } from './_lib/http'
import { query, type Statement } from './_lib/db'
import { checkWait, letInWait, unlessWaiting } from './_lib/newDevices'
import { hasNoPlace, NO_PLACE } from './_lib/homeFamilies'
import { familyChanges } from './_lib/familyMark'
import { authenticate, clientApiLevel, credentialHashes, databaseRule, enforceRateLimit, isSecret, isUuid, type AuthContext } from './_lib/server'
import { APPROVAL_CODE_TRIES, countApprovalTry, requiredCode } from './_lib/invites'
import type { InvitePurpose, MonitorDeviceRole } from '../../types/monitor'

// Builds before remote invites show any waiting request with an Approve button
// and nowhere to type a code. They print this error as it is.
const TYPED_CODES_API_LEVEL = 2
const cannotTypeCode = (request: Request): string =>
  request.headers.get('x-riselight-client')?.startsWith('riselight-ios')
    ? 'To approve this, update RiseLight, or use its website if you already watch there.'
    : 'To approve this, reload this page.'

const decideRequest = async (requestId: string, approverId: string, action: 'approve' | 'reject') => {
  type Row = { result: { status: string; deviceId?: string; role?: string } }
  const decision: Statement = ['select decide_join_request($1, $2, $3) as result', [requestId, approverId, action]]
  const [row] = action === 'approve' ? await unlessWaiting<Row>(letInWait(approverId, requestId), decision) : await query<Row>(...decision)
  return row.result
}

/**
 * Someone who joins from afar is let in only by an approver who has spoken to
 * them: the approver types the six digits on the new phone. Every try counts,
 * before it is compared, so tries sent at the same moment are counted too.
 * The last wrong one turns the request down, and with it the invitation.
 */
const checkTypedCode = async (request: Request, requestId: string, { device, actor }: AuthContext, typed: unknown): Promise<void> => {
  const required = await requiredCode(device.id, actor, requestId)
  if (!required) return
  // Before counting, so that only those who may approve can use up the tries.
  if (!required.canDecide) throw new HttpError(403, 'This device cannot approve that request')
  if (typed === undefined && clientApiLevel(request) < TYPED_CODES_API_LEVEL) throw new HttpError(400, cannotTypeCode(request))
  const digits = typeof typed === 'string' && typed.length <= 20 ? typed.replace(/\D/g, '') : ''
  if (digits.length !== 6) throw new HttpError(400, 'Type the six-digit code from their screen')

  const tried = await countApprovalTry(requestId)
  if (tried <= APPROVAL_CODE_TRIES && digits === required.code.replace(/\D/g, '')) return
  const left = APPROVAL_CODE_TRIES - tried
  if (left > 0) throw new HttpError(403, `That code doesn’t match. ${left} ${left === 1 ? 'try' : 'tries'} left.`)
  try {
    await decideRequest(requestId, device.id, 'reject')
  } catch (error) {
    if (!(error instanceof Error && error.message.includes('not pending'))) throw error
    // Somebody else answered it at the same moment, perhaps with a yes.
    const [answered] = await query<{ status: string }>('select status::text as status from pairing_requests where id = $1', [requestId])
    if (answered?.status === 'approved') throw new HttpError(409, 'Someone else has just approved this request.')
  }
  throw new HttpError(410, 'Too many wrong codes, so this request was turned down. Make a new invitation to try again.')
}

export default endpoint(async (request, context) => {
  const givenId = routeId(request, 'pairing-requests')
  if (!isUuid(givenId)) throw new HttpError(400, 'Pairing request ID required')
  // Postgres ignores an ID's capitals, but the counters keyed by it would not.
  const requestId = givenId.toLowerCase()

  if (request.method === 'GET') {
    const deviceSecret = request.headers.get('x-pairing-device-secret') ?? ''
    if (!isSecret(deviceSecret)) throw new HttpError(401, 'Pairing credential required')
    // The credential is only handed out while the approved device and its
    // member are both still active, and a sitter's access window is open.
    const [pairing] = await query<{
      status: 'pending' | 'approved' | 'rejected'
      approved_device_id: string | null
      household_id: string
      monitor_id: string
      display_name: string
      role: MonitorDeviceRole | null
      purpose: InvitePurpose
      expired: boolean
      cancelled: boolean
    }>(
      `select r.status::text as status, d.id as approved_device_id, r.household_id, d.monitor_id, r.display_name,
              case when d.id is null or m.id is null then null else legacy_member_role(m.access_role)::text end as role,
              r.purpose::text as purpose, r.expires_at <= now() as expired, i.revoked_at is not null as cancelled
         from pairing_requests r
         join pairing_invites i on i.id = r.invite_id
         left join devices d on d.id = r.approved_device_id and d.revoked_at is null
         left join members m on m.id = d.member_id and m.removed_at is null
               and (m.access_expires_at is null or m.access_expires_at > now())
        where r.id = $1 and r.requested_credential_hash = any($2::text[])`,
      [requestId, credentialHashes(deviceSecret)]
    )
    if (!pairing) throw new HttpError(404, 'Pairing request not found')
    // The remote join screen polls slowly. The in-person flow in older builds
    // asks every 2 seconds, which this limit would cut off.
    if (pairing.purpose !== 'nursery_pairing') await enforceRateLimit(`join-status:${requestId}`, 60)
    // Extra fields beside the three statuses older clients know.
    if (pairing.status === 'pending') return json(pairing.expired ? { status: 'pending', expired: true } : { status: 'pending' })
    if (pairing.status === 'rejected') return json(pairing.cancelled ? { status: 'rejected', cancelled: true } : { status: 'rejected' })
    if (!pairing.approved_device_id || !pairing.role) return json({ status: 'rejected' })

    return json({
      status: 'approved',
      credential: {
        deviceId: pairing.approved_device_id,
        secret: deviceSecret,
        role: pairing.role,
        monitorId: pairing.monitor_id,
        householdId: pairing.household_id,
        displayName: pairing.display_name
      }
    })
  }

  only(request, ['POST'])
  // No action check here: decide_join_request authorizes per purpose under
  // the household lock (any member may approve a request to add their own
  // phone; the in-person code needs the nursery, the owner or an admin).
  const auth = await authenticate(request)
  const body = await readJson<{ action?: 'approve' | 'reject'; code?: unknown }>(request)
  if (body.action !== 'approve' && body.action !== 'reject') throw new HttpError(400, 'Approve or reject action required')
  // Before a code is tried: it would use up a try for nothing.
  if (body.action === 'approve' && auth.device.kind === 'nursery') await checkWait(letInWait(auth.device.id, requestId))
  // Many may have asked while there was still a place. The request goes on waiting.
  if (body.action === 'approve' && await hasNoPlace(auth.device.household_id)) throw new HttpError(409, NO_PLACE)
  await familyChanges(auth.device.household_id, context)
  if (body.action === 'approve') await checkTypedCode(request, requestId, auth, body.code)

  try {
    // The legacy response shape: older bundles read status, deviceId and role.
    const { status, deviceId, role } = await decideRequest(requestId, auth.device.id, body.action)
    return json(deviceId ? { status, deviceId, role } : { status })
  } catch (error) {
    return databaseRule(error, {
      'not pending': new HttpError(404, 'Pending pairing request not found'),
      'not authorized': new HttpError(403, 'This device cannot approve that request'),
      'invite was cancelled': new HttpError(410, 'That invitation was cancelled'),
      'inviter no longer has access': new HttpError(410, 'Whoever sent that invitation no longer has access'),
      'access window has ended': new HttpError(410, 'That invitation’s access window has already ended'),
      'no nursery in scope': new HttpError(409, 'That invitation no longer covers any nursery'),
      'member not found': new HttpError(404, 'That family member no longer has access'),
      'unsupported pairing purpose': new HttpError(400, 'That request cannot be approved here')
    })
  }
})
