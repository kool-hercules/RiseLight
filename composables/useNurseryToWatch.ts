import type { DeviceCredential, FamilyDevice } from '../types/monitor'
import { AlreadyInFamilyError } from '../utils/alreadyInFamily'
import { getFamilyDevices, MonitorApiError } from '../utils/monitorApi'
import { isNurseryInOtherTab } from '../utils/nurseryHere'
import { linkedPhones, watchingPhones } from '../utils/nurseryStatus'
import { getBrowserStorage } from '../utils/safeStorage'
import { clearSetUp } from '../utils/setUpMarker'
import { writeOpensOn, type OpensOn } from '../utils/startPage'
import { useLostSoundRing } from './useLostSoundRing'
import { useMonitorCredential } from './useMonitorCredential'
import { useMonitorFamily } from './useMonitorFamily'
import { CONFIRM_REFUSAL_MS, useNurseries } from './useNurseries'
import { useNurseryIdentity } from './useNurseryIdentity'
import { useSettings } from './useSettings'

// A phone that was set up as a nursery becomes one to watch from
// (components/family/NurseryToWatch.vue). The server has no way for a nursery to
// remove its own room: phones that watch it keep it in their list, as off.

/** Another tab may still send this room, so nothing has changed. */
export class OtherTabError extends Error {
  /** `known`: false if this browser can't tell. */
  constructor (readonly known: boolean) {
    super('RiseLight may be open in another tab.')
    this.name = 'OtherTabError'
  }
}
const refuseOtherTabs = async (): Promise<void> => {
  const open = await isNurseryInOtherTab()
  if (open !== false) throw new OtherTabError(open === true)
}

/** Who would lose this room. */
export interface NurseryWatchers {
  deviceId: string
  /** Names of the phones that can watch it; empty also if the server no longer lets this device in. */
  phones: string[]
}

export const useNurseryToWatch = () => {
  const credentials = useMonitorCredential()
  const nursery = (): DeviceCredential | null => {
    const credential = credentials.credential.value as DeviceCredential | null
    return credential?.role === 'monitor' ? credential : null
  }

  /** The family's devices; none if the server no longer lets this one in, and null without an answer. */
  const familyDevices = async (credential: DeviceCredential): Promise<FamilyDevice[] | null> => {
    for (let refusals = 0; ;) {
      try {
        return (await getFamilyDevices(credential)).devices
      } catch (cause) {
        if (!(cause instanceof MonitorApiError && cause.status === 401)) return null
        // One refusal may be a passing fault.
        if (++refusals > 1) return []
        await new Promise(resolve => setTimeout(resolve, CONFIRM_REFUSAL_MS))
      }
    }
  }

  /** Throws OtherTabError. Null without an answer: then nobody can say who still watches, and nothing may change. */
  const watchers = async (): Promise<NurseryWatchers | null> => {
    const credential = nursery()
    if (!credential) return null
    await refuseOtherTabs()
    const devices = await familyDevices(credential)
    return devices && { deviceId: credential.deviceId, phones: watchingPhones(devices, useNurseryIdentity().name.value).map(device => device.displayName) }
  }

  /** Only after somebody here has confirmed it, for the nursery they were asked about. Throws, with nothing changed, if it can't. */
  const stopBeingNursery = async (deviceId: string, opensOn: OpensOn = 'rooms'): Promise<void> => {
    if (nursery()?.deviceId !== deviceId) throw new AlreadyInFamilyError()
    // Asked again: one may have been opened since the question.
    await refuseOtherTabs()
    await credentials.clear()
    // Also stops the camera and microphone, if they were on. Left on, this phone would stay a light.
    useSettings().switchMonitor(false)
    useNurseryIdentity().setUnfinished(false)
    clearSetUp()
    useMonitorFamily().forget()
    useNurseries().forget()
    writeOpensOn(getBrowserStorage(), opensOn)
    // The app never rings on a nursery, and has to know that this isn't one.
    void useLostSoundRing().recheck().catch(() => undefined)
  }

  /**
   * Back to just a night light, for a nursery no phone is linked to. The server
   * is asked again, and any phone in the family keeps it a nursery. Throws like
   * stopBeingNursery().
   */
  const stopIfUnwatched = async (): Promise<'done' | 'linked' | 'unreachable'> => {
    const credential = nursery()
    if (!credential) return 'done'
    await refuseOtherTabs()
    const devices = await familyDevices(credential)
    if (!devices) return 'unreachable'
    if (linkedPhones(devices).length) return 'linked'
    await stopBeingNursery(credential.deviceId, 'light')
    return 'done'
  }

  return { watchers, stopBeingNursery, stopIfUnwatched }
}
