import { AccessToken, TrackSource } from 'livekit-server-sdk'
import { endpoint, HttpError, json, only, clientIp } from './_lib/http'
import { authenticate, enforceRateLimit, isUuid, liveKitConfig } from './_lib/server'
import { requireNursery } from './_lib/nurseries'
import { directService, directServiceFor, idleService, isPhoneApp, isSharper, wakeNursery } from './_lib/connection'
import { talkIsOn } from './_lib/talk'
import { noticesFor, noticesOn } from './_lib/notices'
import { can } from './_lib/permissions'
import { controlIsOn } from './_lib/roomControl'
import { isMediaPurpose, mediaIdentity, TALK_PURPOSE, type MediaPurpose, type TalkPurpose } from '../../utils/monitorIdentity'

// The body is optional: older clients post `{}`, which means video (the web
// viewer's connection, which also carries audio off iOS), and name no nursery,
// which means the device's home one.
const optionsOf = async (request: Request): Promise<{ purpose: MediaPurpose | TalkPurpose; nurseryId?: string; followsChoices?: boolean }> => {
  const text = await request.text()
  if (!text.trim()) return { purpose: 'video' }
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    throw new HttpError(400, 'Invalid JSON')
  }
  const { purpose = 'video', nurseryId, followsChoices } = (body ?? {}) as { purpose?: unknown; nurseryId?: unknown; followsChoices?: unknown }
  if (!isMediaPurpose(purpose) && purpose !== TALK_PURPOSE) throw new HttpError(400, "purpose must be 'audio', 'video' or 'talk'")
  // A malformed choice is an error, never quietly the home nursery.
  if (nurseryId !== undefined && !isUuid(nurseryId)) throw new HttpError(400, 'nurseryId must be a nursery ID')
  return { purpose, nurseryId, followsChoices: followsChoices === true }
}

export default endpoint(async (request, context) => {
  only(request, ['POST'])
  const auth = await authenticate(request)
  const { device, member } = auth
  const { purpose, nurseryId, followsChoices = false } = await optionsOf(request)
  const talking = purpose === TALK_PURPOSE
  // Counted apart: however often somebody talks, the phone may still ask to watch.
  await enforceRateLimit(`${talking ? 'talk' : 'media'}:${device.id}:${clientIp(request, context)}`, 30, 60)
  const talk = talkIsOn(auth)
  // Not a 403, which would tell the phone that it has lost its access.
  if (talking && !(talk && device.kind === 'member')) throw new HttpError(409, 'Talking to the room is off')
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
    // To talk, a phone sends its microphone and nothing else, and receives
    // nothing. The connection it watches on sends no sound or picture.
    canPublish: device.kind === 'nursery' || talking,
    ...(talking && { canPublishSources: [TrackSource.MICROPHONE] }),
    // A phone: only to ask the iPad for a change. The iPad checks who asks (room-control.ts).
    canPublishData: device.kind === 'nursery' ||
      (purpose === 'video' && controlIsOn(device.household_id) && can(auth.actor, 'room.control')),
    // To say how its camera and microphone are (_lib/presence.ts).
    canUpdateOwnMetadata: device.kind === 'nursery',
    // The iPad receives only where parents may talk. It takes only a phone that also watches.
    canSubscribe: device.kind === 'member' ? !talking : talk
  })

  // Whoever talks is watching already, so the iPad is there.
  if (talking) return json({
    token: await access.toJwt(),
    wsUrl: config.url,
    roomName: nursery.room_name,
    role: device.role,
    purpose,
    nursery: { id: nursery.id, displayName: nursery.display_name }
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
    // So a phone offers to talk, and an iPad listens for it, only where that is on.
    ...(talk && { talk: true }),
    // So an iPad listens and looks only for what a phone chose.
    ...notices,
    // So an iPad sends a sharper picture only where it may, and only directly.
    ...(direct && device.kind === 'nursery' && isSharper(device.household_id) && { sharper: true })
  })
})
