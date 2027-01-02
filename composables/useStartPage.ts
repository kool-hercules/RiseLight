import { ref } from 'vue'
import { Capacitor } from '@capacitor/core'
import type { RouteLocationNormalized } from 'vue-router'
import { joinInviteFromHash, joinLinkNotice, offerJoinInvite } from '../utils/joinInvite'
import { getBrowserStorage } from '../utils/safeStorage'
import { canReadStart, isPhoneDevice, readLightUsed, readMonitorOff, readMonitorOn, readOpensOn, START_PATHS, startPage, type StartPage } from '../utils/startPage'
import { useFirstVisit } from './useFirstVisit'
import { useMonitorCredential } from './useMonitorCredential'
import { usePendingJoin } from './usePendingJoin'

// Sends each page load, and each step inside the app, to the page this device
// belongs on (utils/startPage.ts). See plugins/startPage.client.ts.

/** Longer than this without an answer from storage, and the light comes on. */
export const START_LIMIT_MS = 2_000

export const WAKE_ALARMS_AFTER_MS = 5_000

/** Nobody has said what this device is for: left alone, it goes to the light. */
const unknownDevice = ref(false)
/** This visit is on the light, though the device opens on its rooms. Kept through a reload: a light never becomes something else by itself. */
const LIGHT_VISIT = 'riselight-light-visit'

const session = (): Storage | null => {
  try { return window.sessionStorage } catch { return null }
}
const setLightVisit = (on: boolean): void => {
  try {
    if (on) session()?.setItem(LIGHT_VISIT, '1')
    else session()?.removeItem(LIGHT_VISIT)
  } catch { /* Then a reload opens the rooms. */ }
}
const isLightVisit = (): boolean => {
  try { return session()?.getItem(LIGHT_VISIT) === '1' } catch { return false }
}

const where = (path: string): string => path.replace(/\/+$/, '') || '/'
export const isPhoneHere = (): boolean => isPhoneDevice(navigator, screen)
const isBrowser = (): boolean => !Capacitor.isNativePlatform()
/** What to call this device. */
export const deviceHere = (): 'phone' | 'iPad' | 'tablet' | 'computer' =>
  isPhoneHere() ? 'phone'
    : /iPad/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1) ? 'iPad'
      : /Android/.test(navigator.userAgent) ? 'tablet' : 'computer'

const linkedAs = (): 'nursery' | 'parent' | 'unknown' | null => {
  const { credential, error, ready } = useMonitorCredential()
  if (credential.value) return credential.value.role === 'monitor' ? 'nursery' : 'parent'
  return !ready.value || error.value ? 'unknown' : null
}

const look = async (): Promise<StartPage> => {
  await useMonitorCredential().load()
  const waiting = linkedAs() === null ? await usePendingJoin().load() : null
  const storage = getBrowserStorage()
  return startPage({
    linkedAs: canReadStart(storage) ? linkedAs() : 'unknown',
    monitorOn: readMonitorOn(storage),
    monitorOff: readMonitorOff(storage),
    opensOn: readOpensOn(storage),
    joining: waiting !== null && Date.parse(waiting.expiresAt) > Date.now(),
    lightUsed: readLightUsed(storage),
    phone: isPhoneHere(),
    browser: isBrowser()
  })
}

const inTime = async (): Promise<StartPage | null> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      look().catch(() => 'light' as const),
      new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), START_LIMIT_MS) })
    ])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Not linked, and still no device to link when its rooms are opened: it was a
 * nursery, or nobody can tell. The app's own start never asks for the rooms, so
 * there the light somebody chose counts too; in a browser the address was typed.
 */
const isKeptOnLight = (): boolean => {
  const storage = getBrowserStorage()
  return !canReadStart(storage) || readMonitorOn(storage) || (!isBrowser() && readOpensOn(storage) === 'light')
}
/** Nobody has said that this device is for watching. */
const isUnknown = (start: StartPage): boolean => start === 'ask' || (isBrowser() && readOpensOn(getBrowserStorage()) !== 'rooms')

/** Where a page load goes instead, or null to stay. */
const onLoad = async (to: RouteLocationNormalized): Promise<string | null> => {
  const page = where(to.path)
  if (!['/', '/start', '/link', '/monitor', '/join', '/sign-in'].includes(page)) return null
  const start = await inTime()
  const role = linkedAs()
  // Back from Google or Apple. A nursery never signs in.
  if (page === '/sign-in') return role === 'nursery' ? '/' : null
  if (page === '/monitor' || page === '/join') {
    if (role === 'nursery') {
      const invite = page === '/join' ? joinInviteFromHash(to.hash) : null
      if (invite) {
        // Kept for a phone that is used to watch instead (NurseryToWatch.vue).
        if (isPhoneHere()) offerJoinInvite(invite)
        joinLinkNotice.value = true
      }
      return '/'
    }
    if (page === '/join') return null
    // Asked for by its own address, so a slow answer is waited for there.
    if (start === null) return null
    const invited = 'invite' in to.query || 'claim' in to.query
    if (role === 'unknown' || (role === null && start === 'light' && !invited && isKeptOnLight())) return '/'
    if (role === 'parent') setLightVisit(false)
    if (role === 'parent' || invited) return null
    unknownDevice.value = isUnknown(start)
    // Also one that has run out: the join screen says so.
    return usePendingJoin().pendingJoin.value ? '/join/' : '/link/'
  }
  // In a browser, the address for linking is one somebody asked for.
  if (page === '/link' && isBrowser() && role === null && start !== null && start !== 'join' && !isKeptOnLight()) {
    unknownDevice.value = isUnknown(start)
    return null
  }
  const next = start === null || (page === '/' && (start === 'rooms' || start === 'ask') && isLightVisit()) ? 'light' : start
  return where(START_PATHS[next]) === page ? null : START_PATHS[next]
}

let loaded = false
/** For the router: every step, the first included. */
const guard = async (to: RouteLocationNormalized): Promise<string | null> => {
  if (!loaded) {
    loaded = true
    // First of all: what follows leaves traces of its own.
    useFirstVisit().look()
    const next = await onLoad(to)
    if (where(next ?? to.path) === '/monitor' && linkedAs() === 'parent') void keepWakeAlarms()
    return next
  }
  const page = where(to.path)
  // Even by a link inside the app, a nursery stays on its light.
  if (linkedAs() === 'nursery') return page === '/' ? null : '/'
  if (page === '/') setLightVisit(true)
  else if (page === '/monitor') setLightVisit(false)
  return null
}

// The app's light plans its "okay to get up" notifications a week ahead, each
// time it opens. A phone that opens on its rooms still has to, or they stop.
const keepWakeAlarms = async (): Promise<void> => {
  if (!Capacitor.isNativePlatform()) return
  // The rooms come first: on iOS these wait in the same line as the monitor's own calls.
  await new Promise(resolve => setTimeout(resolve, WAKE_ALARMS_AFTER_MS))
  const { renewWakeAlarms } = await import('./useWakeAlarm')
  await renewWakeAlarms()
}

export const useStartPage = () => ({ guard, unknownDevice, isPhoneHere })
