import { endpoint, json, only } from './_lib/http'
import { query } from './_lib/db'
import { authenticate, credentialHash, opaqueSecret } from './_lib/server'

export default endpoint(async request => {
  only(request, ['POST'])
  const device = await authenticate(request, ['monitor', 'owner'])
  const invite = opaqueSecret()
  const expiresInSeconds = 300
  const expiresAt = new Date(Date.now() + expiresInSeconds * 1000).toISOString()
  await query(
    `insert into pairing_invites (household_id, monitor_id, created_by_device_id, invite_hash, expires_at)
     values ($1, $2, $3, $4, $5)`,
    [device.household_id, device.monitor_id, device.id, credentialHash(invite), expiresAt]
  )
  // A plain web link: any phone camera opens it straight into the join
  // screen with the invitation filled in, and a laptop can paste it.
  const link = new URL('/monitor/', new URL(request.url).origin)
  link.searchParams.set('invite', invite)
  return json({ invite, qrPayload: link.toString(), expiresAt, expiresInSeconds }, 201)
})
