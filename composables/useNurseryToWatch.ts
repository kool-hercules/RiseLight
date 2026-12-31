import type { DeviceCredential } from '../types/monitor'
import { AlreadyInFamilyError } from '../utils/alreadyInFamily'
import { getFamilyDevices, MonitorApiError } from '../utils/monitorApi'
import { getBrowserStorage } from '../utils/safeStorage'
import { clearSetUp } from '../utils/setUpMarker'
import { writeOpensOn } from '../utils/startPage'
import { useLostSoundRing } from './useLostSoundRing'
import { useMonitorCredential } from './useMonitorCredential'
import { useMonitorFamily } from './useMonitorFamily'
import { CONFIRM_REFUSAL_MS, useNurseries } from './useNurseries'
import { useNurseryIdentity } from './useNurseryIdentity'
import { useSettings } from './useSettings'

// A phone that was set up as a nursery becomes one to watch from
// (components/family/NurseryToWatch.vue). The server has no way for a nursery to
// remove its own room: phones that watch it keep it in their list, as off.

/** Who would lose this room. */
export interface NurseryWatchers {
  deviceId: string
  /** Names of the phones linked to it; empty also if the server no longer lets this device in. */
  phones: string[]
}

export const useNurseryToWatch = () => {
  const credentials = useMonitorCredential()
  const nursery = (): DeviceCredential | null => {
    const credential = credentials.credential.value as DeviceCredential | null
    return credential?.role === 'monitor' ? credential : null
  }

  /** Null without an answer: then nobody can say who still watches, and nothing may change. */
  const watchers = async (): Promise<NurseryWatchers | null> => {
    const credential = nursery()
    if (!credential) return null
    for (let refusals = 0; ;) {
      try {
        const { devices } = await getFamilyDevices(credential)
        return { deviceId: credential.deviceId, phones: devices.filter(device => !device.revokedAt).map(device => device.displayName) }
      } catch (cause) {
        if (!(cause instanceof MonitorApiError && cause.status === 401)) return null
        // One refusal may be a passing fault.
        if (++refusals > 1) return { deviceId: credential.deviceId, phones: [] }
        await new Promise(resolve => setTimeout(resolve, CONFIRM_REFUSAL_MS))
      }
    }
  }

  /** Only after somebody here has confirmed it, for the nursery they were asked about. Throws, with nothing changed, if it can't. */
  const stopBeingNursery = async (deviceId: string): Promise<void> => {
    if (nursery()?.deviceId !== deviceId) throw new AlreadyInFamilyError()
    await credentials.clear()
    // Also stops the camera and microphone, if they were on. Left on, this phone would stay a light.
    useSettings().switchMonitor(false)
    useNurseryIdentity().setUnfinished(false)
    clearSetUp()
    useMonitorFamily().forget()
    useNurseries().forget()
    writeOpensOn(getBrowserStorage(), 'rooms')
    // The app never rings on a nursery, and has to know that this isn't one.
    void useLostSoundRing().recheck().catch(() => undefined)
  }

  return { watchers, stopBeingNursery }
}
