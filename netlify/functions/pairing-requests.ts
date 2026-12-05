import { endpoint, HttpError, json, only, readJson, routeId } from './_lib/http'
import { query } from './_lib/db'
import {
  authenticate,
  credentialHash,
  databaseRule,
  isSecret,
  isUuid,
  MAXIMUM_VIEWERS,
  PAIRING_REQUEST_LIFETIME_SECONDS
} from './_lib/server'

export default endpoint(async request => {
  const requestId = routeId(request, 'pairing-requests')
  if (!isUuid(requestId)) throw new HttpError(400, 'Pairing request ID required')

  if (request.method === 'GET') {
    const deviceSecret = request.headers.get('x-pairing-device-secret') ?? ''
    if (!isSecret(deviceSecret)) throw new HttpError(401, 'Pairing credential required')
    const [pairing] = await query<{
      status: 'pending' | 'approved' | 'rejected'
      approved_device_id: string | null
      household_id: string
      monitor_id: string
      display_name: string
      role: string | null
    }>(
      `select r.status::text as status, r.approved_device_id, r.household_id, r.monitor_id, r.display_name, d.role::text as role
         from pairing_requests r
         left join devices d on d.id = r.approved_device_id and d.revoked_at is null
        where r.id = $1 and r.requested_credential_hash = $2`,
      [requestId, credentialHash(deviceSecret)]
    )
    if (!pairing) throw new HttpError(404, 'Pairing request not found')
    if (pairing.status !== 'approved') return json({ status: pairing.status })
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
  const approver = await authenticate(request, ['monitor', 'owner'])
  const body = await readJson<{ action?: 'approve' | 'reject' }>(request)
  if (body.action !== 'approve' && body.action !== 'reject') throw new HttpError(400, 'Approve or reject action required')

  try {
    const [row] = await query<{ result: unknown }>(
      'select decide_monitor_pairing($1, $2, $3, $4, $5) as result',
      [requestId, approver.id, body.action, MAXIMUM_VIEWERS, PAIRING_REQUEST_LIFETIME_SECONDS]
    )
    return json(row.result)
  } catch (error) {
    return databaseRule(error, {
      'not pending': new HttpError(404, 'Pending pairing request not found'),
      'viewer limit reached': new HttpError(409, `Only ${MAXIMUM_VIEWERS} family devices can be paired. Remove one first.`)
    })
  }
})
