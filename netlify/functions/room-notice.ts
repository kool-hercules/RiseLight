import { endpoint, HttpError, json, only, readJson } from './_lib/http'
import { noticesFor, tellPhones } from './_lib/notices'
import { requireNursery } from './_lib/nurseries'
import { authenticate, enforceRateLimit, isUuid } from './_lib/server'

// From a nursery iPad:
// GET   what its phones want to be told of now, for when it is told to ask again
// POST  { nurseryId, id, notice }: there was sound or movement. `id` stays the same from
//       try to try. Never what was heard or seen. Its answer says what GET says too, so
//       that an iPad that missed a change stops here.
export default endpoint(async (request, context) => {
  only(request, ['GET', 'POST'])
  const auth = await authenticate(request)
  const { device } = auth
  if (device.kind !== 'nursery') throw new HttpError(403, 'Only a nursery can do this')
  if (request.method === 'GET') {
    await enforceRateLimit(`room-notice-ask:${device.id}`, 60, 300)
    return json(await noticesFor(device, true))
  }

  const { nurseryId, id, notice } = await readJson<{ nurseryId?: unknown; id?: unknown; notice?: unknown }>(request) ?? {}
  if (!isUuid(nurseryId) || !isUuid(id) || (notice !== 'sound' && notice !== 'motion')) throw new HttpError(400, 'A nursery, an ID and what it was are required')
  await enforceRateLimit(`room-notice:${device.id}`, 120, 3600)
  // Its own room only, and not one it was moved out of since.
  const nursery = await requireNursery(auth, nurseryId)
  // The iPad takes a 5xx for "try again", and stops at anything else.
  const [told, answer] = await Promise.all([tellPhones(device.household_id, nursery, { id, notice }, context), noticesFor(device, true)])
  if (told === 'again' || told === 'some') throw new HttpError(503, 'Not every phone was told', told === 'some' ? { reason: 'some_told' } : {})
  // Not taken: this room had too many, and the iPad says so.
  return json({ taken: told !== 'limited', ...answer })
})
