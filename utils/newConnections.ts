import { ref } from 'vue'
import type { NewConnection } from '../types/monitor'
import { getBrowserStorage, safeGetItem, safeSetItem } from './safeStorage'

// "An account was connected" is said on every device of that person until it is
// answered on one of them. The server remembers that for the person, and this
// browser for itself: at once, and when it was answered where it was done. On the phone it was done on it waits until that is opened
// again: the one who did it knows, but the phone may belong to somebody else.

const SEEN_KEY = 'riselight-connections-seen-v1'
const KEEP = 20

const readSeen = (): number[] => {
  try {
    const value = JSON.parse(safeGetItem(getBrowserStorage(), SEEN_KEY) ?? '[]') as unknown
    return Array.isArray(value) ? value.filter(Number.isSafeInteger) : []
  } catch {
    return []
  }
}
export const noteSeen = (id: number): void => {
  safeSetItem(getBrowserStorage(), SEEN_KEY, JSON.stringify([...readSeen(), id].slice(-KEEP)))
}

/** Until this page is hidden or loaded anew: an app on the Home Screen can stay loaded for weeks. */
const justConnectedHere = ref(false)
export const noteConnectedHere = (): void => {
  justConnectedHere.value = true
  const hidden = (): void => {
    if (document.visibilityState === 'visible') return
    justConnectedHere.value = false
    document.removeEventListener('visibilitychange', hidden)
  }
  document.addEventListener('visibilitychange', hidden)
}

/** The next one to tell about here, or null. */
export const nextConnection = (connections: readonly NewConnection[] | undefined): NewConnection | null => {
  const seen = readSeen()
  return connections?.find(({ id, here }) => !seen.includes(id) && !(here && justConnectedHere.value)) ?? null
}
