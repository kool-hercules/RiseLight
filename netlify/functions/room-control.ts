import { clientIp, endpoint, HttpError, json, only } from './_lib/http'
import { requireNursery } from './_lib/nurseries'
import { controlIsOn, phonesInControl } from './_lib/roomControl'
import { authenticate, enforceRateLimit } from './_lib/server'

// GET /room-control: a nursery iPad asks which phones may change its light. It
// obeys no other, whatever a phone says of itself. None where that is off.
export default endpoint(async (request, context) => {
  only(request, ['GET'])
  const auth = await authenticate(request)
  const { device } = auth
  if (device.kind !== 'nursery') throw new HttpError(403, 'Only a nursery device can ask this')
  if (!controlIsOn(device.household_id)) return json({ devices: [] })
  await enforceRateLimit(`room-control:${device.id}:${clientIp(request, context)}`, 30, 60)
  const nursery = await requireNursery(auth)
  return json({ devices: await phonesInControl(device.household_id, nursery.id) })
})
