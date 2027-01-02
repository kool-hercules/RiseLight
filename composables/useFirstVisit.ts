import { readonly, ref } from 'vue'
import { Capacitor } from '@capacitor/core'
import { getBrowserStorage, safeGetItem, safeSetItem } from '../utils/safeStorage'
import { readMonitorOn } from '../utils/startPage'

// Somebody opens RiseLight in a browser for the very first time: the one time a
// light comes on by itself. Anything that says this device was used before
// counts against it, and so does not knowing: a nursery must never light up.

const KEY = 'riselight-first-visit-v1'
const OURS = /riselight|nightlight/i

/** What a device that watches or is watched leaves, also from another tab since this visit began. */
const LINKED = /credential|nursery|set-up|join|opens-on/i

const active = ref(false)
/** It went dark because nobody used it. A tap lights it again, for as long as before. */
const rested = ref(false)

const session = (): Storage | null => {
  try { return window.sessionStorage } catch { return null }
}
const hasKey = (store: Storage, what: RegExp): boolean => {
  for (let index = 0; index < store.length; index++) if (what.test(store.key(index) ?? '')) return true
  return false
}
/** Kept as an icon: put there by somebody, perhaps on the iPad in the child's room. */
const isHomeScreen = (): boolean =>
  (navigator as { standalone?: boolean }).standalone === true || window.matchMedia?.('(display-mode: standalone)').matches === true

/** Before anything else reads or writes storage: once per page load (useStartPage.ts). */
const look = (): void => {
  active.value = rested.value = false
  if (Capacitor.isNativePlatform() || isHomeScreen()) return
  try {
    const local = window.localStorage
    const visit = window.sessionStorage
    // The same visit, loaded again.
    const before = visit.getItem(KEY)
    if (before === 'on' || before === 'dark') {
      const goesOn = local.getItem(KEY) === '1' && !hasKey(local, LINKED) && !readMonitorOn(local)
      active.value = goesOn && before === 'on'
      rested.value = goesOn && before === 'dark'
      return
    }
    // The offline worker is there from an earlier visit, whatever became of the rest.
    if (hasKey(local, OURS) || hasKey(visit, OURS) || navigator.serviceWorker?.controller) return
    // Never again by itself. Without a note of that it doesn't begin, and
    // nothing may say that it did: a reload would light up.
    if (!safeSetItem(getBrowserStorage(), KEY, '1') || safeGetItem(getBrowserStorage(), KEY) !== '1') return
    visit.setItem(KEY, 'on')
    active.value = true
  } catch {
    // No answer: dark.
  }
}
const end = (): void => {
  active.value = rested.value = false
  try { session()?.removeItem(KEY) } catch { /* It isn't shown again on this page. */ }
}

/** Dark, also after a reload, until somebody taps. */
const rest = (): void => {
  end()
  rested.value = true
  try { session()?.setItem(KEY, 'dark') } catch { /* A reload is dark without it too. */ }
}
/** By a tap. What is noted stays dark: a reload never lights it up. */
const wake = (): void => {
  rested.value = false
  active.value = true
}

export const useFirstVisit = () => ({ active: readonly(active), rested: readonly(rested), look, rest, wake, end })
