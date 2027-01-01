import { endpoint, HttpError, json, only, readJson } from './_lib/http'
import { choicesOf, choose, forgetPhone, isReachable, noticesOn, saveAddress } from './_lib/notices'
import { accessibleNurseries, requireNursery } from './_lib/nurseries'
import { authenticate, enforceRateLimit, isUuid } from './_lib/server'

const isApple = (address: unknown): address is string => typeof address === 'string' && /^[0-9a-f]{64,200}$/i.test(address)

// Alerts on one phone, from rooms nobody watches:
// GET     whether they are offered at all, whether this phone is reached, and its choice for each room
// POST    { nurseryId, choice } chooses for one room
//         { kind: 'apple', address } is where this phone is reached
// DELETE  forgets all of that, for a phone that leaves its family
export default endpoint(async (request, context) => {
  only(request, ['GET', 'POST', 'DELETE'])
  const auth = await authenticate(request)
  const { device } = auth
  if (device.kind !== 'member') throw new HttpError(403, 'Only a phone can do this')
  const forgets = request.method === 'DELETE'
  // Whatever was saved can be forgotten also after alerts were switched off.
  if (!forgets && !noticesOn(device.household_id)) return json({ offered: false })
  await enforceRateLimit(`notice-settings:${device.id}`, 120, 300)

  if (forgets) {
    await forgetPhone(device, context)
    return json({ forgotten: true })
  }
  if (request.method === 'POST') {
    const { nurseryId, choice, kind, address } = await readJson<Record<string, unknown>>(request) ?? {}
    if (address !== undefined) {
      if (kind !== 'apple' || !isApple(address)) throw new HttpError(400, 'That is no address for notifications')
      await saveAddress(device.id, kind, address.toLowerCase(), context)
      return json({ offered: true, reachable: true })
    }
    if (!isUuid(nurseryId) || (choice !== 'off' && choice !== 'sound' && choice !== 'sound and movement')) throw new HttpError(400, 'A nursery and a choice are required')
    const nursery = await requireNursery(auth, nurseryId)
    await choose(device, nursery.id, choice, context)
    return json({ offered: true, choice })
  }
  const [nurseries, choices, reachable] = await Promise.all([accessibleNurseries(auth), choicesOf(device.id), isReachable(device.id)])
  return json({ offered: true, reachable, rooms: nurseries.map(({ id }) => ({ id, choice: choices.get(id) ?? 'off' })) })
})
