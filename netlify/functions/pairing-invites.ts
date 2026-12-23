import { endpoint, json, only } from './_lib/http'
import { query } from './_lib/db'
import { authenticate, credentialHash, enforceRateLimit, opaqueSecret } from './_lib/server'

export const INVITE_LIFETIME_SECONDS = 300

export default endpoint(async request => {
  only(request, ['POST'])
  const { device, member } = await authenticate(request, 'invite.pairing_code')
  // Abuse protection instead of a device cap: the QR is made on demand, so a
  // few per minute is generous for a person and still bounds a script.
  await enforceRateLimit(`invite:${device.id}`, 30, 3600)
  const invite = opaqueSecret()
  const expiresInSeconds = INVITE_LIFETIME_SECONDS
  const expiresAt = new Date(Date.now() + expiresInSeconds * 1000).toISOString()
  // One live pairing code per household: creating one retires the earlier
  // unused, unexpired ones in the same statement, so a code that was replaced
  // on screen cannot still be redeemed. Other invite kinds are left alone.
  await query(
    `with retired as (
       update pairing_invites set expires_at = now()
        where household_id = $1 and purpose = 'nursery_pairing' and consumed_at is null and expires_at > now()
     )
     insert into pairing_invites (household_id, monitor_id, created_by_device_id, created_by_member_id, invite_hash, expires_at, purpose)
     values ($1, $2, $3, $4, $5, $6, 'nursery_pairing')`,
    [device.household_id, device.monitor_id, device.id, member?.id ?? null, credentialHash(invite), expiresAt]
  )
  // A plain web link: any phone camera opens it straight into the join
  // screen with the invitation filled in, and a laptop can paste it.
  const link = new URL('/monitor/', new URL(request.url).origin)
  link.searchParams.set('invite', invite)
  return json({ invite, qrPayload: link.toString(), expiresAt, expiresInSeconds }, 201)
})
