import { endpoint, json, only, readJson, clientIp } from './_lib/http'
import { query } from './_lib/db'
import { credentialHash, enforceRateLimit, fingerprint, isSecret, PAIRING_REQUEST_LIFETIME_SECONDS, validName } from './_lib/server'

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
  // A request lives 30 minutes, or until the invite would have expired if
  // that is later (remote invites). An invite for a deleted family, or with no
  // live nursery to home the request on, is treated as expired. A nursery's
  // claim code adds a room, not a phone: nursery-claims.ts redeems those.
  const [created] = await query<{ id: string }>(
    `with invite as (
       update pairing_invites set consumed_at = now()
        where invite_hash = $1 and purpose <> 'nursery_claim' and consumed_at is null and revoked_at is null and expires_at > now()
          and exists (select 1 from households h where h.id = pairing_invites.household_id and h.deleted_at is null)
          and exists (
            select 1 from monitors n
             where n.household_id = pairing_invites.household_id and n.removed_at is null
               and (pairing_invites.monitor_id is null or n.id = pairing_invites.monitor_id)
          )
        returning id, household_id, monitor_id, purpose, expires_at
     )
     insert into pairing_requests (
       id, invite_id, household_id, monitor_id, display_name, requested_credential_hash, fingerprint,
       purpose, device_kind, expires_at
     )
     select $2, invite.id, invite.household_id,
            coalesce(invite.monitor_id, (
              select n.id from monitors n
               where n.household_id = invite.household_id and n.removed_at is null
               order by n.sort_order, n.created_at limit 1
            )),
            $3, $4, $5, invite.purpose, 'member',
            greatest(now() + make_interval(secs => $6), invite.expires_at)
       from invite
     returning id`,
    [credentialHash(body.invite), requestId, displayName, credentialHash(body.deviceSecret), requestFingerprint, PAIRING_REQUEST_LIFETIME_SECONDS]
  )
  if (!created) return json({ error: 'Invitation is expired or already used' }, 410)

  return json({ requestId, fingerprint: requestFingerprint, status: 'pending' }, 202)
})
