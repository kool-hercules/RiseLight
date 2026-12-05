import { endpoint, json, only, readJson, clientIp } from './_lib/http'
import { query } from './_lib/db'
import { credentialHash, enforceRateLimit, fingerprint, isSecret, validName } from './_lib/server'

export default endpoint(async (request, context) => {
  only(request, ['POST'])
  await enforceRateLimit(`redeem:${clientIp(request, context)}`, 12)
  const body = await readJson<{ invite?: string; deviceName?: string; deviceSecret?: string }>(request)
  if (!isSecret(body.invite)) return json({ error: 'Invalid invitation' }, 400)
  if (!isSecret(body.deviceSecret)) return json({ error: 'Invalid device credential' }, 400)
  const displayName = validName(body.deviceName)

  const requestId = crypto.randomUUID()
  const requestFingerprint = fingerprint(body.invite, requestId)

  // Consuming the invite and creating the request is one statement: two
  // devices racing on the same QR code get exactly one request between them.
  const [created] = await query<{ id: string }>(
    `with invite as (
       update pairing_invites set consumed_at = now()
        where invite_hash = $1 and consumed_at is null and expires_at > now()
        returning id, household_id, monitor_id
     )
     insert into pairing_requests (id, invite_id, household_id, monitor_id, display_name, requested_credential_hash, fingerprint)
     select $2, id, household_id, monitor_id, $3, $4, $5 from invite
     returning id`,
    [credentialHash(body.invite), requestId, displayName, credentialHash(body.deviceSecret), requestFingerprint]
  )
  if (!created) return json({ error: 'Invitation is expired or already used' }, 410)

  return json({ requestId, fingerprint: requestFingerprint, status: 'pending' }, 202)
})
