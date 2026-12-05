import { AccessToken } from 'livekit-server-sdk'
import { endpoint, json, only, clientIp } from './_lib/http'
import { authenticate, enforceRateLimit, liveKitConfig } from './_lib/server'

export default endpoint(async (request, context) => {
  only(request, ['POST'])
  const device = await authenticate(request)
  await enforceRateLimit(`media:${device.id}:${clientIp(request, context)}`, 30, 60)
  const config = liveKitConfig()
  const access = new AccessToken(config.apiKey, config.apiSecret, {
    identity: device.id,
    name: device.display_name,
    // Short-lived: LiveKit refreshes tokens for connected participants, so
    // this only bounds how long a leaked or revoked token can start a join.
    ttl: '2m',
    metadata: JSON.stringify({ role: device.role })
  })
  access.addGrant({
    roomJoin: true,
    room: device.room_name,
    canPublish: device.role === 'monitor',
    canPublishData: device.role === 'monitor',
    canSubscribe: device.role !== 'monitor'
  })

  return json({
    token: await access.toJwt(),
    wsUrl: config.url,
    roomName: device.room_name,
    role: device.role
  })
})
