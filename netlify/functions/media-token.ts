import { AccessToken } from 'livekit-server-sdk'
import { endpoint, HttpError, json, only, clientIp } from './_lib/http'
import { authenticate, enforceRateLimit, isUuid, liveKitConfig } from './_lib/server'
import { requireNursery } from './_lib/nurseries'
import { directService, directServiceFor, idleService, isPhoneApp, isSharper, wakeNursery } from './_lib/connection'
import { noticesFor, noticesOn } from './_lib/notices'
import { can } from './_lib/permissions'
import { controlIsOn } from './_lib/roomControl'
import { isMediaPurpose, mediaIdentity, type MediaPurpose } from '../../utils/monitorIdentity'

// The body is optional: older clients post `{}`, which means video (the web
// viewer's connection, which also carries audio off iOS), and name no nursery,
// which means the device's home one.
const optionsOf = async (request: Request): Promise<{ purpose: MediaPurpose; nurseryId?: string; followsChoices?: boolean }> => {
  const text = await request.text()
  if (!text.trim()) return { purpose: 'video' }
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    throw new HttpError(400, 'Invalid JSON')
  }
  const { purpose = 'video', nurseryId, followsChoices } = (body ?? {}) as { purpose?: unknown; nurseryId?: unknown; followsChoices?: unknown }
  if (!isMediaPurpose(purpose)) throw new HttpError(400, "purpose must be 'audio' or 'video'")
  // A malformed choice is an error, never quietly the home nursery.
  if (nurseryId !== undefined && !isUuid(nurseryId)) throw new HttpError(400, 'nurseryId must be a nursery ID')
  return { purpose, nurseryId, followsChoices: followsChoices === true }
}

export default endpoint(async (request, context) => {
  only(request, ['POST'])
  const auth = await authenticate(request)
  const { device, member } = auth
  const { purpose, nurseryId, followsChoices = false } = await optionsOf(request)
  await enforceRateLimit(`media:${device.id}:${clientIp(request, context)}`, 30, 60)
  const nursery = await requireNursery(auth, nurseryId).catch(async error => {
    // Refused because the device lost access since the check above? Then say
    // that (401), so it stops for good instead of retrying a missing room.
    await authenticate(request)
    throw error
  })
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
    room: nursery.room_name,
    canPublish: device.kind === 'nursery',
    // A phone: only to ask the iPad for a change. The iPad checks who asks (room-control.ts).
    canPublishData: device.kind === 'nursery' ||
      (purpose === 'video' && controlIsOn(device.household_id) && can(auth.actor, 'room.control')),
    // To say how its camera and microphone are (_lib/presence.ts).
    canUpdateOwnMetadata: device.kind === 'nursery',
    canSubscribe: device.kind === 'member'
  })

  // An iPad nobody was watching may have left LiveKit: call it back. This holds
  // the token up for two seconds at worst, and not at all where the connection
  // service is off. If the call fails, it goes on after the response.
  const [token, direct, directInApp, idle, notices] = await Promise.all([
    access.toJwt(),
    directService(device.household_id),
    device.kind === 'member' && isPhoneApp(request) ? directServiceFor(request, device) : null,
    device.kind === 'nursery' ? idleService(device.household_id) : null,
    noticesFor(device, followsChoices),
    device.kind === 'member' ? wakeNursery(device.household_id, nursery.id, context) : undefined
  ])

  return json({
    token,
    wsUrl: config.url,
    roomName: nursery.room_name,
    role: device.role,
    purpose,
    // Says which room this really is, so clients label what is live from the
    // server's answer rather than from what was asked for.
    nursery: { id: nursery.id, displayName: nursery.display_name },
    nurseryCount: nursery.nursery_count,
    // So a phone asks about direct streaming only where it is on.
    ...(direct && { direct: true }),
    // The iPhone app goes by this alone. Its builds from before it ignore both.
    ...(directInApp && { directInApp: true }),
    // So an iPad leaves LiveKit only where it may.
    ...(idle && { idle: true }),
    // So the iPhone app offers alerts only where they are on. Asks the database nothing.
    ...(device.kind === 'member' && isPhoneApp(request) && noticesOn(device.household_id) && { alerts: true }),
    // So an iPad listens and looks only for what a phone chose.
    ...notices,
    // So an iPad sends a sharper picture only where it may, and only directly.
    ...(direct && device.kind === 'nursery' && isSharper(device.household_id) && { sharper: true })
  })
})
