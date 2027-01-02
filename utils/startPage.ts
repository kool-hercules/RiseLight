import { ONBOARDING_STORAGE_KEY } from './onboarding'
import { canRead, safeGetItem, safeSetItem, type StorageLike } from './safeStorage'
import { SETTINGS_STORAGE_KEY } from './settings'

// Which page this device opens on. A nursery that opens anywhere but on its
// light leaves a child without the light and parents without a monitor, so
// whatever isn't certain opens on the light.

export type StartPage = 'light' | 'rooms' | 'join' | 'link' | 'ask'
export type OpensOn = 'light' | 'rooms'

export const START_PATHS: Record<StartPage, string> = {
  light: '/', rooms: '/monitor/', join: '/join/', link: '/link/', ask: '/start/'
}

/** A device nobody touches goes to the light after this: it may be an iPad that lost its storage at night. */
export const LEFT_ALONE_MS = 2 * 60_000
/** And after this once somebody has begun to link it: the code is on another phone, perhaps in another room. */
export const LINKING_ALONE_MS = 20 * 60_000

export interface StartFacts {
  /** What this device is linked as. 'unknown': storage can't be read, or didn't answer in time. */
  linkedAs: 'nursery' | 'parent' | 'unknown' | null
  /** The monitor was switched on in this device's settings. */
  monitorOn: boolean
  /** They could be read, and say that it is off. */
  monitorOff: boolean
  /** What somebody chose here, or what linking it said. */
  opensOn: OpensOn | null
  /** A request to join a family waits for its approval. */
  joining: boolean
  /** The night light was used here. */
  lightUsed: boolean
  phone: boolean
  /** Not the app. The website is a night light first; the app is for watching, so it still asks. */
  browser: boolean
}

/** For the plain address, and wherever a saved address would ask or link again. */
export const startPage = (facts: StartFacts): StartPage => {
  if (facts.linkedAs === 'nursery' || facts.linkedAs === 'unknown') return 'light'
  if (facts.linkedAs === 'parent') {
    if (facts.opensOn) return facts.opensOn
    // Linked before this was asked. An iPad or a computer may stand in a child's room.
    return facts.phone && !facts.monitorOn ? 'rooms' : 'light'
  }
  // Somebody asked to join from here, also if the phone's own monitor was left on.
  if (facts.joining) return 'join'
  // Its link is gone, but it was a nursery.
  if (facts.monitorOn) return 'light'
  if (facts.opensOn === 'rooms' && facts.phone) return 'link'
  if (facts.opensOn === 'light') return 'light'
  if (facts.browser) return 'light'
  // A phone is rarely a child's light. One whose monitor may have been on stays one.
  return facts.lightUsed && !(facts.phone && facts.monitorOff) ? 'light' : 'ask'
}

const OPENS_ON_KEY = 'riselight-opens-on-v1'

export const readOpensOn = (storage: StorageLike | null): OpensOn | null => {
  const value = safeGetItem(storage, OPENS_ON_KEY)
  return value === 'light' || value === 'rooms' ? value : null
}
export const writeOpensOn = (storage: StorageLike | null, value: OpensOn): boolean => safeSetItem(storage, OPENS_ON_KEY, value)

/** False while storage gives no answer: what is stored is then unknown, not missing. */
export const canReadStart = (storage: StorageLike | null): storage is StorageLike => canRead(storage, OPENS_ON_KEY) && canRead(storage, SETTINGS_STORAGE_KEY)

export const readLightUsed = (storage: StorageLike | null): boolean =>
  safeGetItem(storage, SETTINGS_STORAGE_KEY) !== null || safeGetItem(storage, ONBOARDING_STORAGE_KEY) !== null

// Straight from what is stored: reading it through utils/settings.ts can change
// it, and that is for the light itself to do.
export const readMonitorOn = (storage: StorageLike | null): boolean => {
  try {
    return JSON.parse(safeGetItem(storage, SETTINGS_STORAGE_KEY) ?? 'null')?.settings?.monitorEnabled === true
  } catch {
    return false
  }
}

/** Somebody switched it off here, as opposed to nothing readable being stored about it. */
export const readMonitorOff = (storage: StorageLike | null): boolean => {
  try {
    return JSON.parse(safeGetItem(storage, SETTINGS_STORAGE_KEY) ?? 'null')?.settings?.monitorEnabled === false
  } catch {
    return false
  }
}

type Device = Pick<Navigator, 'userAgent' | 'maxTouchPoints'>
/** An iPad says it is a Mac, and so does an iPhone that asks for desktop pages: only the screen tells those apart. */
export const isPhoneDevice = (device: Device, screen: Pick<Screen, 'width' | 'height'>): boolean =>
  /iPhone|iPod|Android.*Mobile/.test(device.userAgent) ||
  (/Macintosh/.test(device.userAgent) && device.maxTouchPoints > 1 && Math.min(screen.width, screen.height) < 600)
