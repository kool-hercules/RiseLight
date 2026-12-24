import { endpoint, json, only, clientIp } from './_lib/http'
import { authenticate, enforceRateLimit } from './_lib/server'
import { requireNursery } from './_lib/nurseries'
import { connectionService, connectionTicket } from './_lib/connection'

// POST /connection-ticket: how a nursery iPad connects to the connection
// service, or { enabled: false }, which means it stays in LiveKit as always.
// Phones don't use the service yet.
export default endpoint(async (request, context) => {
  only(request, ['POST'])
  const at = Date.now()
  const auth = await authenticate(request)
  const service = auth.device.kind === 'nursery' ? connectionService(auth.device.household_id) : null
  if (!service) return json({ enabled: false })
  await enforceRateLimit(`connection:${auth.device.id}:${clientIp(request, context)}`, 30, 60)
  const nursery = await requireNursery(auth)
  return json({
    enabled: true,
    ...await connectionTicket(service, { householdId: auth.device.household_id, nurseryId: nursery.id, deviceId: auth.device.id, at })
  })
})
