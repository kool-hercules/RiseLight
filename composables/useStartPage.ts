import { ref } from 'vue'
import { Capacitor } from '@capacitor/core'
import type { RouteLocationNormalized } from 'vue-router'
import { joinInviteFromHash, joinLinkNotice } from '../utils/joinInvite'
import { getBrowserStorage } from '../utils/safeStorage'
import { isPhoneDevice, readLightUsed, readMonitorOn, readOpensOn, START_PATHS, startPage, type StartPage } from '../utils/startPage'
import { useMonitorCredential } from './useMonitorCredential'
import { usePendingJoin } from './usePendingJoin'

// Sends each page load, and each step inside the app, to the page this device
// belongs on (utils/startPage.ts). See plugins/startPage.client.ts.

/** Longer than this without an answer from storage, and the light comes on. */
export const START_LIMIT_MS = 2_000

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
    linkedAs: storage || linkedAs() ? linkedAs() : 'unknown',
    monitorOn: readMonitorOn(storage),
    opensOn: readOpensOn(storage),
    joining: waiting !== null && Date.parse(waiting.expiresAt) > Date.now(),
    lightUsed: readLightUsed(storage),
    phone: isPhoneHere()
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

/** Where a page load goes instead, or null to stay. */
const onLoad = async (to: RouteLocationNormalized): Promise<string | null> => {
  const page = where(to.path)
  if (!['/', '/start', '/link', '/monitor', '/join'].includes(page)) return null
  const start = await inTime()
  const role = linkedAs()
  if (page === '/monitor' || page === '/join') {
    if (role === 'nursery') {
      if (page === '/join' && joinInviteFromHash(to.hash)) joinLinkNotice.value = true
      return '/'
    }
    if (page === '/join') return null
    // Asked for by its own address, so a slow answer is waited for there.
    if (start === null) return null
    const invited = 'invite' in to.query || 'claim' in to.query
    if (role === 'unknown' || (role === null && start === 'light' && !invited && readMonitorOn(getBrowserStorage()))) return '/'
    if (role === 'parent') setLightVisit(false)
    if (role === 'parent' || invited) return null
    unknownDevice.value = start === 'ask'
    // Also one that has run out: the join screen says so.
    return usePendingJoin().pendingJoin.value ? '/join/' : '/link/'
  }
  const next = start === null || (page === '/' && start === 'rooms' && isLightVisit()) ? 'light' : start
  return where(START_PATHS[next]) === page ? null : START_PATHS[next]
}

let loaded = false
/** For the router: every step, the first included. */
const guard = async (to: RouteLocationNormalized): Promise<string | null> => {
  if (!loaded) {
    loaded = true
    const next = await onLoad(to)
    if (where(next ?? to.path) === '/monitor' && linkedAs() === 'parent') void stopWakeAlarms()
    return next
  }
  const page = where(to.path)
  // Even by a link inside the app, a nursery stays on its light.
  if (linkedAs() === 'nursery') return page === '/' ? null : '/'
  if (page === '/') setLightVisit(linkedAs() === 'parent')
  else if (page === '/monitor') setLightVisit(false)
  return null
}

// The app's light plans a week of "okay to get up" notifications ahead. A
// phone that opens on its rooms has no light to keep them in step with.
const stopWakeAlarms = async (): Promise<void> => {
  if (!Capacitor.isNativePlatform()) return
  const { cancelWakeAlarms } = await import('./useWakeAlarm')
  await cancelWakeAlarms()
}

export const useStartPage = () => ({ guard, unknownDevice, isPhoneHere })
