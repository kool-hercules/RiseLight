import { clientIp, endpoint, HttpError, json, only } from './_lib/http'
import { query } from './_lib/db'
import { requireNursery } from './_lib/nurseries'
import { authenticate, enforceRateLimit } from './_lib/server'

// GET /direct-access: a nursery iPad asks which phones may watch it now. It
// ends its direct streams to any other: no LiveKit room of ours can be closed
// under them.
export default endpoint(async (request, context) => {
  only(request, ['GET'])
  const auth = await authenticate(request)
  if (auth.device.kind !== 'nursery') throw new HttpError(403, 'Only a nursery device can ask this')
  await enforceRateLimit(`direct-access:${auth.device.id}:${clientIp(request, context)}`, 30, 60)
  const nursery = await requireNursery(auth)
  const rows = await query<{ id: string }>(
    `select d.id
       from devices d
       join members m on m.id = d.member_id
      where d.household_id = $1 and d.kind = 'member' and d.revoked_at is null
        and m.removed_at is null and (m.access_expires_at is null or m.access_expires_at > now())
        and $2::uuid in (select member_nursery_ids(m.id))`,
    [auth.device.household_id, nursery.id]
  )
  return json({ devices: rows.map(({ id }) => id) })
})
