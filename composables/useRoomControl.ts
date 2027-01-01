import { onScopeDispose, watch, type Ref } from 'vue'
import type { RemoteLight } from './useRemoteLight'
import type { useRemoteSound } from './useRemoteSound'
import type { DeviceCredential } from '../types/monitor'
import { getRoomControl } from '../utils/monitorApi'
import { createControlAccess } from '../utils/roomControl/access'
import { createRoomControl, type PhoneLine } from '../utils/roomControl/nursery'

/** The nursery iPad's side of changing the room from a phone, for the page that shows its light. */
export const useRoomControl = (options: {
  light: RemoteLight
  sound: ReturnType<typeof useRemoteSound>
  credential: Readonly<Ref<DeviceCredential | null>>
  /** Monitoring is on here. */
  on: () => boolean
  /** What phones say, on either path. */
  listen: (heard: (line: PhoneLine, message: unknown) => void) => void
}): void => {
  const access = createControlAccess(async () => {
    const credential = options.credential.value
    if (credential?.role !== 'monitor') return []
    return (await getRoomControl(credential)).devices
  })
  watch(() => { const { deviceId, householdId, monitorId } = options.credential.value ?? {}; return `${deviceId}/${householdId}/${monitorId}` }, access.forget)
  const control = createRoomControl({ access, parts: { light: options.light.part, sound: options.sound }, on: options.on })
  options.listen(control.heard)
  // The plan moves on, or somebody changes something at the iPad.
  const stop = watch(() => JSON.stringify([options.light.part.now(), options.sound.now()]), control.changed)
  onScopeDispose(stop)
}
