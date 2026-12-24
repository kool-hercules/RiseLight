import { clientIp, endpoint, HttpError, json, only, readJson } from './_lib/http'
import { directSigningKey, signGrant } from './_lib/direct'
import { requireNursery } from './_lib/nurseries'
import { authenticate, enforceRateLimit, isUuid } from './_lib/server'

const FINGERPRINT = /^[0-9A-F]{2}(?::[0-9A-F]{2}){31}$/

// POST /direct-grant { fingerprint, nurseryId? }: our server's word, for the
// other end of a direct connection, that the device with this certificate may
// watch this nursery, or is this nursery.
export default endpoint(async (request, context) => {
  only(request, ['POST'])
  const at = Date.now()
  const auth = await authenticate(request)
  const { fingerprint, nurseryId } = await readJson<{ fingerprint?: unknown; nurseryId?: unknown } | null>(request) ?? {}
  if (typeof fingerprint !== 'string' || !FINGERPRINT.test(fingerprint)) throw new HttpError(400, 'A certificate fingerprint is required')
  if (nurseryId !== undefined && !isUuid(nurseryId)) throw new HttpError(400, 'nurseryId must be a nursery ID')
  const signingKey = directSigningKey(auth.device.household_id)
  if (!signingKey) throw new HttpError(409, 'Direct streaming is off')
  await enforceRateLimit(`direct:${auth.device.id}:${clientIp(request, context)}`, 30, 60)
  const nursery = await requireNursery(auth, nurseryId)
  const signed = signGrant(signingKey, {
    kind: auth.device.kind,
    nursery: nursery.id,
    device: auth.device.id,
    fingerprint,
    at,
    accessEndsAt: auth.member?.access_expires_at ?? null
  })
  // Our clock, so neither end depends on its own.
  return json({ ...signed, at: Date.now() })
})
