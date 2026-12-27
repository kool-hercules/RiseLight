import { computed } from 'vue'
import type { DeviceCredential } from '../types/monitor'
import { roomsLost } from '../utils/nurseryNames'
import { useMonitorCredential } from './useMonitorCredential'
import { useNurseries } from './useNurseries'

/** What this phone would lose by leaving its family, for every place that warns about it. */
export const useFamilyRooms = () => {
  const { credential } = useMonitorCredential()
  const nurseries = useNurseries()
  return {
    /** "stop showing Leo and Maya", or every room until (or unless) their names are known. */
    lost: computed(() => roomsLost(nurseries.list.value?.nurseries.map(({ displayName }) => displayName) ?? [])),
    /** Owners and admins can add an iPad to the family. */
    canAdd: computed(() => credential.value?.role === 'owner'),
    /** Asks for the names, unless they are here. The warning stands without them. */
    load: async (): Promise<void> => {
      if (!nurseries.list.value) await nurseries.refresh(credential.value as DeviceCredential | null).catch(() => undefined)
    }
  }
}
