import type { NewConnection } from '../types/monitor'
import { getBrowserStorage, safeGetItem, safeSetItem } from './safeStorage'

// "An account was connected" is said on every device of that person until it is
// answered there. On the phone it was done on it waits for the next visit: the
// one who did it knows, but the phone may belong to somebody else.

const SEEN_KEY = 'riselight-connections-seen-v1'
const HERE_KEY = 'riselight-connected-here'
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
export const noteConnectedHere = (): void => {
  try { window.sessionStorage.setItem(HERE_KEY, '1') } catch { /* Then it is said at once. */ }
}
const justConnectedHere = (): boolean => {
  try { return window.sessionStorage.getItem(HERE_KEY) === '1' } catch { return false }
}

/** The next one to tell about here, or null. */
export const nextConnection = (connections: readonly NewConnection[] | undefined): NewConnection | null => {
  const seen = readSeen()
  return connections?.find(({ id, here }) => !seen.includes(id) && !(here && justConnectedHere())) ?? null
}
