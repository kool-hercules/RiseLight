import { computed, readonly, ref } from 'vue'
import { isIpad } from '../utils/isIpad'
import { isNurseryHere } from '../utils/nurseryHere'
import { getBrowserStorage, safeGetItem, safeRemoveItem, safeSetItem } from '../utils/safeStorage'
import { isStoredAsNursery } from './useMonitorCredential'

export const RING_ON_IPAD_KEY = 'riselight-ring-on-ipad-v1'

const nursery = ref(false)
const ipad = ref(false)
const ringOnIpad = ref(false)
const read = (): void => {
  ipad.value = isIpad()
  ringOnIpad.value = safeGetItem(getBrowserStorage(), RING_ON_IPAD_KEY) === 'on'
}
/**
 * Why no alarm may sound on this device, or null where it may. An iPad may be
 * lying next to the baby, and one browser can't see what another on it is used
 * for, so it rings only if a parent has asked for that in this browser. A
 * device known to be a nursery never does.
 */
const quiet = computed<'nursery' | 'ipad' | null>(() => nursery.value ? 'nursery' : ipad.value && !ringOnIpad.value ? 'ipad' : null)

/** One answer for every alarm and the page around them. */
export const useAlarmHere = () => {
  read()
  return {
    quiet,
    ipad: readonly(ipad),
    ringOnIpad: readonly(ringOnIpad),
    setRingOnIpad: (on: boolean): void => {
      ringOnIpad.value = on
      if (on) safeSetItem(getBrowserStorage(), RING_ON_IPAD_KEY, 'on')
      else safeRemoveItem(getBrowserStorage(), RING_ON_IPAD_KEY)
    },
    /** Another tab may have made this device a nursery, or turned ringing off, since. */
    recheck: async (): Promise<void> => {
      read()
      nursery.value = await isNurseryHere(async () => isStoredAsNursery()) ?? nursery.value
    }
  }
}
