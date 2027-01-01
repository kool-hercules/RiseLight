import { clientIp, endpoint, HttpError, json, only } from './_lib/http'
import { directService, phonesAllowed } from './_lib/connection'
import { requireNursery } from './_lib/nurseries'
import { authenticate, enforceRateLimit } from './_lib/server'
import { talkIsOn } from './_lib/talk'

// GET /direct-access: a nursery iPad asks which phones may watch it now, and
// ends its direct streams to any other: no LiveKit room of ours can be closed
// under them. None where direct streaming is off, so switching it off ends
// them too. connection-ticket gives the same list on every connection.
// `talk`: parents may still talk to the room, directly or through LiveKit.
export default endpoint(async (request, context) => {
  only(request, ['GET'])
  const auth = await authenticate(request)
  const { device } = auth
  if (device.kind !== 'nursery') throw new HttpError(403, 'Only a nursery device can ask this')
  const talk = talkIsOn(auth) && { talk: true }
  if (!await directService(device.household_id)) return json({ devices: [], ...talk })
  await enforceRateLimit(`direct-access:${device.id}:${clientIp(request, context)}`, 30, 60)
  const nursery = await requireNursery(auth)
  return json({ devices: await phonesAllowed(device.household_id, nursery.id), ...talk })
})
