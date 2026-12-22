import { computed, ref } from 'vue'
import { getBrowserStorage } from '../utils/safeStorage'

export const NIGHT_VIEW_STORAGE_KEY = 'riselight-monitor-night-view'

// Display-only brightening for the parent's screen; the nursery's stream is
// untouched. Tuned on the maths of the filter chain (brightness clips at
// 1/brightness, so a bigger multiplier whites out lit rooms sooner):
//   source level   0.02  0.05  0.10  0.20  0.30  0.40  0.50
//   shown           .04   .11   .22   .44   .66   .88   1.0
// Dark shapes lift about 2x and a normally lit room (up to ~0.4) is not
// blown out. The first guess, brightness(2.6) contrast(1.35), crushed
// everything under ~0.05 to black and clipped from 0.38 up, so contrast is
// left out: contrast above 1 darkens the very shadows this view is for.
export const NIGHT_VIEW_FILTER = 'brightness(2.2) saturate(0.5)'

const read = (): boolean => {
  try {
    return getBrowserStorage()?.getItem(NIGHT_VIEW_STORAGE_KEY) === '1'
  } catch {
    return false
  }
}

const write = (on: boolean): void => {
  try {
    getBrowserStorage()?.setItem(NIGHT_VIEW_STORAGE_KEY, on ? '1' : '0')
  } catch {
    // Private mode or a full quota: the choice just lasts until reload.
  }
}

export const useNightView = () => {
  const enabled = ref(read())
  const toggle = (): void => {
    enabled.value = !enabled.value
    write(enabled.value)
  }
  return {
    enabled,
    toggle,
    filter: computed(() => (enabled.value ? NIGHT_VIEW_FILTER : undefined))
  }
}
