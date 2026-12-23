import { endpoint, HttpError, json, only, readJson, routeId } from './_lib/http'
import { query } from './_lib/db'
import { authenticate, credentialHash, databaseRule, enforceRateLimit, isSecret, isUuid } from './_lib/server'
import type { InvitePurpose, MonitorDeviceRole } from '../../types/monitor'

export default endpoint(async request => {
  const requestId = routeId(request, 'pairing-requests')
  if (!isUuid(requestId)) throw new HttpError(400, 'Pairing request ID required')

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
        where r.id = $1 and r.requested_credential_hash = $2`,
      [requestId, credentialHash(deviceSecret)]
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
  const { device: approver } = await authenticate(request)
  const body = await readJson<{ action?: 'approve' | 'reject' }>(request)
  if (body.action !== 'approve' && body.action !== 'reject') throw new HttpError(400, 'Approve or reject action required')

  try {
    const [row] = await query<{ result: { status: string; deviceId?: string; role?: string } }>(
      'select decide_join_request($1, $2, $3) as result',
      [requestId, approver.id, body.action]
    )
    // The legacy response shape: older bundles read status, deviceId and role.
    const { status, deviceId, role } = row.result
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
