import { endpoint, HttpError, json, only } from './_lib/http'
import { query } from './_lib/db'
import { authenticate, credentialHash, databaseRule, enforceRateLimit, opaqueSecret } from './_lib/server'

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
  // on screen cannot still be redeemed. Other invite kinds are left alone. The
  // household is locked first, as claim_nursery does, so the two can't deadlock,
  // and a device that is being removed at this moment can't leave a code behind.
  const [created] = await query<{ id: string }>(
    `with family as materialized (
       select a.household_id as id from lock_family_actor($3) a where a.household_id = $1
     ), retired as (
       update pairing_invites set expires_at = now()
        where household_id = (select id from family) and purpose = 'nursery_pairing' and consumed_at is null and expires_at > now()
     )
     insert into pairing_invites (household_id, monitor_id, created_by_device_id, created_by_member_id, invite_hash, expires_at, purpose)
     -- An owner's or admin's phone whose home nursery was removed uses another.
     select family.id, room.id, $3, $4, $5, $6, 'nursery_pairing'
       from family cross join lateral (
         select n.id from monitors n
          where n.household_id = family.id and n.removed_at is null and (n.id = $2 or $4::uuid is not null)
          order by n.id = $2 desc, n.sort_order, n.created_at limit 1
       ) room
     returning id`,
    [device.household_id, device.monitor_id, device.id, member?.id ?? null, credentialHash(invite), expiresAt]
  ).catch(error => databaseRule(error, { 'not authorized': new HttpError(403, 'This device can’t make a code') }))
  // This nursery joined another family while the code was being made.
  if (!created) throw new HttpError(409, 'This device has just moved to another family. Try again.')
  // A plain web link: any phone camera opens it straight into the join
  // screen with the invitation filled in, and a laptop can paste it.
  const link = new URL('/monitor/', new URL(request.url).origin)
  link.searchParams.set('invite', invite)
  return json({ invite, qrPayload: link.toString(), expiresAt, expiresInSeconds }, 201)
})
