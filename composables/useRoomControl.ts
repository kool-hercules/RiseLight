import { onScopeDispose, watch, type Ref } from 'vue'
import type { RemoteLight } from './useRemoteLight'
import type { useRemoteSound } from './useRemoteSound'
import type { useMonitorPublisher } from './useMonitorPublisher'
import type { DeviceCredential } from '../types/monitor'
import { getRoomControl } from '../utils/monitorApi'
import { createControlAccess } from '../utils/roomControl/access'
import { readCameraChange, type CameraNow } from '../utils/roomControl/messages'
import { createRoomControl, type ControlledPart, type PhoneLine } from '../utils/roomControl/nursery'

/** The nursery iPad's side of changing the room from a phone, for the page that shows its light. */
export const useRoomControl = (options: {
  light: RemoteLight
  sound: ReturnType<typeof useRemoteSound>
  camera: Pick<ReturnType<typeof useMonitorPublisher>, 'camera' | 'turnCamera' | 'lookForCameras'>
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
  const camera: ControlledPart<CameraNow> = {
    now: () => ({ ...options.camera.camera.value }),
    asked: () => { void options.camera.lookForCameras() },
    change: set => {
      const wanted = readCameraChange(set)
      if (!wanted) return 'value'
      return options.camera.camera.value.can ? options.camera.turnCamera(wanted.facing) : 'not-now'
    }
  }
  const control = createRoomControl({ access, parts: { light: options.light.part, sound: options.sound, camera }, on: options.on })
  options.listen(control.heard)
  // The plan moves on, or somebody changes something at the iPad.
  const stop = watch(() => JSON.stringify([options.light.part.now(), options.sound.now(), camera.now()]), control.changed)
  onScopeDispose(stop)
}
