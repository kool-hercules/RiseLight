import { Capacitor } from '@capacitor/core'
import { getBrowserStorage, safeGetItem, safeRemoveItem, safeSetItem } from './safeStorage'

// A set-up is under way, for a page loaded in the middle of it: its own again,
// or another tab's. While the tab that wrote this is open, nobody else may undo
// what it did (useNurserySetUp.ts).

export interface SetUpMarker {
  /** It switched the monitor on itself. Without that, the monitor was somebody's choice. */
  on: boolean
  tab: string
  at: number
}

const KEY = 'riselight-set-up-v1'
const LOCK = 'riselight-set-up'
/** Without locks nobody can tell whether another tab is still open. A set-up nobody touches closes itself before this. */
const ABANDONED_MS = 20 * 60_000

const sessionStore = (): Storage | null => {
  try {
    return window.sessionStorage
  } catch {
    return null
  }
}
let page: string | null = null
/** Survives a reload, and ends with the tab. Safari before 15.4 has no crypto.randomUUID. */
const tab = (): string => {
  const store = sessionStore()
  page ??= safeGetItem(store, KEY) ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
  safeSetItem(store, KEY, page)
  return page
}

export const readSetUp = (): SetUpMarker | null => {
  try {
    const value = JSON.parse(safeGetItem(getBrowserStorage(), KEY) ?? 'null') as Partial<SetUpMarker> | null
    return typeof value?.tab === 'string' ? { on: value.on === true, tab: value.tab, at: Number(value.at) || 0 } : null
  } catch {
    return null
  }
}
/** False if the browser refuses to store it. */
export const markSetUp = (on: boolean): boolean =>
  safeSetItem(getBrowserStorage(), KEY, JSON.stringify({ on, tab: tab(), at: Date.now() } satisfies SetUpMarker))
export const isOwnSetUp = (marker: SetUpMarker | null): boolean => marker?.tab === tab()
export const clearSetUp = (): void => { safeRemoveItem(getBrowserStorage(), KEY) }

/** Tells other tabs that this one is at it, until released, reloaded or closed. */
export const holdSetUp = (): (() => void) => {
  let release = (): void => undefined
  const held = new Promise<void>(resolve => { release = resolve })
  try {
    void navigator.locks?.request(LOCK, { mode: 'shared' }, () => held).catch(() => undefined)
  } catch {
    // Without locks, isAbandoned() goes by the tab and the time.
  }
  return release
}

/** Nobody is at it any more: that page was reloaded, or closed for good. */
export const isAbandoned = async (marker: SetUpMarker): Promise<boolean> => {
  // The app has no tabs.
  if (Capacitor.isNativePlatform()) return true
  try {
    const locks = await navigator.locks?.query()
    if (locks) return !locks.held?.some(lock => lock.name === LOCK)
  } catch {
    // As without locks.
  }
  return isOwnSetUp(marker) || Date.now() - marker.at > ABANDONED_MS
}
