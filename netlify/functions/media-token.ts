import { AccessToken } from 'livekit-server-sdk'
import { endpoint, HttpError, json, only, clientIp } from './_lib/http'
import { authenticate, enforceRateLimit, liveKitConfig } from './_lib/server'
import { isMediaPurpose, mediaIdentity, type MediaPurpose } from '../../utils/monitorIdentity'

// The body is optional: older clients post `{}`, which means video (the web
// viewer's connection, which also carries audio off iOS).
const purposeOf = async (request: Request): Promise<MediaPurpose> => {
  const text = await request.text()
  if (!text.trim()) return 'video'
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    throw new HttpError(400, 'Invalid JSON')
  }
  const purpose = (body as { purpose?: unknown } | null)?.purpose
  if (purpose === undefined) return 'video'
  if (!isMediaPurpose(purpose)) throw new HttpError(400, "purpose must be 'audio' or 'video'")
  return purpose
}

export default endpoint(async (request, context) => {
  only(request, ['POST'])
  const { device, member } = await authenticate(request)
  const purpose = await purposeOf(request)
  await enforceRateLimit(`media:${device.id}:${clientIp(request, context)}`, 30, 60)
  const config = liveKitConfig()
  const access = new AccessToken(config.apiKey, config.apiSecret, {
    // `<deviceId>:<purpose>`, so a parent's native audio and web video
    // connections can be in the room together without evicting each other.
    identity: mediaIdentity(device.id, purpose),
    name: device.display_name,
    // Short-lived: LiveKit refreshes tokens for connected participants, so
    // this only bounds how long a leaked or revoked token can start a join.
    ttl: '2m',
    // expire-sitters.ts reads accessExpiresAt to end a sitter's open connection.
    metadata: JSON.stringify({ role: device.role, ...(member?.access_expires_at ? { accessExpiresAt: member.access_expires_at } : {}) })
  })
  access.addGrant({
    roomJoin: true,
    room: device.room_name,
    canPublish: device.kind === 'nursery',
    canPublishData: device.kind === 'nursery',
    canSubscribe: device.kind === 'member'
  })

  return json({
    token: await access.toJwt(),
    wsUrl: config.url,
    roomName: device.room_name,
    role: device.role,
    purpose
  })
})
