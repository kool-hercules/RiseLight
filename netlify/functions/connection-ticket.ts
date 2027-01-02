import { endpoint, HttpError, json, only, clientIp, readJson } from './_lib/http'
import { authenticate, enforceRateLimit, isUuid } from './_lib/server'
import { requireNursery } from './_lib/nurseries'
import { connectionService, directServiceFor, isPhoneApp, nurseryTicket, phonesAllowed, phoneTicket, streamGrant } from './_lib/connection'
import { hasNoPlace } from './_lib/homeFamilies'
import { talkIsOn } from './_lib/talk'
import { isFingerprint } from './_lib/direct'
import { noticesOn } from './_lib/notices'
import { isMediaPurpose } from '../../utils/monitorIdentity'

// POST /connection-ticket { nurseryId?, purpose?, fingerprint? }: how a device
// connects to the connection service, or { enabled: false }. For a nursery iPad
// that means it stays in LiveKit as always; for a phone, that there is only
// LiveKit. An iPad names no nursery, and a phone may, as in media-token.
//
// Where direct streaming is on, the same request saves two more. With the
// fingerprint of its certificate, a device also gets what /direct-grant would
// give it, and an iPad always gets what /direct-access would say.
export default endpoint(async (request, context) => {
  only(request, ['POST'])
  const at = Date.now()
  const auth = await authenticate(request)
  const { device, member } = auth
  const direct = await directServiceFor(request, device)
  const service = device.kind === 'nursery' ? direct ?? await connectionService(device.household_id) : direct
  if (!service) return json({ enabled: false })
  const { nurseryId, purpose = 'video', fingerprint } =
    await readJson<{ nurseryId?: unknown; purpose?: unknown; fingerprint?: unknown } | null>(request) ?? {}
  if (nurseryId !== undefined && !isUuid(nurseryId)) throw new HttpError(400, 'nurseryId must be a nursery ID')
  if (!isMediaPurpose(purpose)) throw new HttpError(400, "purpose must be 'audio' or 'video'")
  if (fingerprint !== undefined && !isFingerprint(fingerprint)) throw new HttpError(400, 'fingerprint must be a SHA-256 certificate fingerprint')
  await enforceRateLimit(`connection:${device.id}:${clientIp(request, context)}`, 30, 60)
  const nursery = await requireNursery(auth, nurseryId)
  if (device.kind === 'nursery' && await hasNoPlace(device.household_id)) return json({ enabled: false })

  const asking = { householdId: device.household_id, nurseryId: nursery.id, deviceId: device.id, at, accessEndsAt: member?.access_expires_at ?? null }
  const [ticket, grant, devices] = await Promise.all([
    device.kind === 'nursery' ? nurseryTicket(service, asking) : phoneTicket(service, { ...asking, purpose }),
    direct && fingerprint ? streamGrant(direct, { ...asking, kind: device.kind, fingerprint }) : null,
    direct && device.kind === 'nursery' ? phonesAllowed(device.household_id, nursery.id) : null
  ])
  return json({ enabled: true, ...ticket, ...grant, ...(devices && { devices, ...(talkIsOn(auth) && { talk: true }) }),
    // As in media-token, which a phone at home may never ask.
    ...(device.kind === 'member' && isPhoneApp(request) && noticesOn(device.household_id) && { alerts: true }) })
})
