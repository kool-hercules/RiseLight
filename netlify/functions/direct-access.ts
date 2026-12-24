import { clientIp, endpoint, HttpError, json, only, readJson } from './_lib/http'
import { query } from './_lib/db'
import { requireNursery } from './_lib/nurseries'
import { authenticate, enforceRateLimit, isUuid } from './_lib/server'

const MOST_DEVICES = 20

// POST /direct-access { devices }: a nursery iPad asks which of the phones it
// is streaming to directly may still watch it. The iPad ends the others: no
// LiveKit room of ours can be closed under them.
export default endpoint(async (request, context) => {
  only(request, ['POST'])
  const auth = await authenticate(request)
  if (auth.device.kind !== 'nursery') throw new HttpError(403, 'Only a nursery device can ask this')
  const { devices } = await readJson<{ devices?: unknown } | null>(request) ?? {}
  if (!Array.isArray(devices) || devices.length > MOST_DEVICES || !devices.every(isUuid)) throw new HttpError(400, 'devices must be device IDs')
  await enforceRateLimit(`direct-access:${auth.device.id}:${clientIp(request, context)}`, 30, 60)
  const nursery = await requireNursery(auth)
  const rows = await query<{ id: string }>(
    `select d.id
       from devices d
       join members m on m.id = d.member_id
      where d.id = any($1::uuid[]) and d.household_id = $2 and d.kind = 'member' and d.revoked_at is null
        and m.removed_at is null and (m.access_expires_at is null or m.access_expires_at > now())
        and $3::uuid in (select member_nursery_ids(m.id))`,
    [devices, auth.device.household_id, nursery.id]
  )
  return json({ allowed: rows.map(({ id }) => id) })
})
