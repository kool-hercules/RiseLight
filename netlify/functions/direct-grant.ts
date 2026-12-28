import { clientIp, endpoint, HttpError, json, only, readJson } from './_lib/http'
import { directServiceFor, streamGrant } from './_lib/connection'
import { isFingerprint } from './_lib/direct'
import { requireNursery } from './_lib/nurseries'
import { authenticate, enforceRateLimit, isUuid } from './_lib/server'

// POST /direct-grant { fingerprint, nurseryId?, session? }: our server's word,
// for the other end of a direct stream, that the device with this certificate
// may watch this nursery, or is this nursery; and the public key to check the
// other end's with. { enabled: false } where direct streaming is off. For
// renewals: the first one can come with connection-ticket.
export default endpoint(async (request, context) => {
  only(request, ['POST'])
  const at = Date.now()
  const auth = await authenticate(request)
  const { device, member } = auth
  const service = await directServiceFor(request, device)
  if (!service) return json({ enabled: false })
  const { fingerprint, nurseryId, session } =
    await readJson<{ fingerprint?: unknown; nurseryId?: unknown; session?: unknown } | null>(request) ?? {}
  if (!isFingerprint(fingerprint)) throw new HttpError(400, 'fingerprint must be a SHA-256 certificate fingerprint')
  if (nurseryId !== undefined && !isUuid(nurseryId)) throw new HttpError(400, 'nurseryId must be a nursery ID')
  // An iPad's grant is for every phone it answers.
  if (session !== undefined && (!isUuid(session) || device.kind === 'nursery')) throw new HttpError(400, "session must be a phone's session ID")
  await enforceRateLimit(`direct:${device.id}:${clientIp(request, context)}`, 30, 60)
  const nursery = await requireNursery(auth, nurseryId)
  return json({
    enabled: true,
    ...await streamGrant(service, {
      kind: device.kind, nurseryId: nursery.id, deviceId: device.id, session, fingerprint, at, accessEndsAt: member?.access_expires_at ?? null
    })
  })
})
