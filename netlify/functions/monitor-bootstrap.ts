import { endpoint, json, only, readJson, clientIp } from './_lib/http'
import { query } from './_lib/db'
import { credentialHash, enforceRateLimit, newRoomName, opaqueSecret, validName } from './_lib/server'

export default endpoint(async (request, context) => {
  only(request, ['POST'])
  await enforceRateLimit(`bootstrap:${clientIp(request, context)}`, 5, 3600)
  const body = await readJson<{ displayName?: string }>(request)
  const displayName = validName(body.displayName ?? 'Nursery')
  const deviceName = `${displayName} device`
  const secret = opaqueSecret()

  // One statement, so a failure leaves no half-created household behind.
  const [created] = await query<{ device_id: string; monitor_id: string; household_id: string; display_name: string }>(
    `with household as (
       insert into households default values returning id
     ), monitor as (
       insert into monitors (household_id, room_name, display_name)
       select id, $1, $2 from household
       returning id, household_id, display_name
     ), device as (
       insert into devices (household_id, monitor_id, display_name, kind, role, credential_hash)
       select household_id, id, $3, 'nursery', 'monitor', $4 from monitor
       returning id
     )
     select device.id as device_id, monitor.id as monitor_id, monitor.household_id, monitor.display_name
       from device, monitor`,
    [newRoomName(), displayName, deviceName, credentialHash(secret)]
  )

  return json({
    credential: {
      deviceId: created.device_id,
      secret,
      role: 'monitor',
      monitorId: created.monitor_id,
      householdId: created.household_id,
      displayName: deviceName
    },
    monitor: { id: created.monitor_id, displayName: created.display_name }
  }, 201)
})
