import { Capacitor } from '@capacitor/core'
import type { CapturePermission } from './nurseryStatus'
import { getBrowserStorage, safeGetItem, safeRemoveItem, safeSetItem } from './safeStorage'

const STORAGE_KEY = 'riselight-capture-allowed'

// The iOS and Android apps get permission from the system, once, and their web
// view can't tell us, so the last time it worked is the best answer. A website
// may be asked again after every reload, so there it proves nothing.
export const rememberCapture = (allowed: boolean): void => {
  if (!Capacitor.isNativePlatform()) return
  if (allowed) safeSetItem(getBrowserStorage(), STORAGE_KEY, '1')
  else safeRemoveItem(getBrowserStorage(), STORAGE_KEY)
}

/** Whether the camera and microphone would open without anyone tapping Allow. Never prompts. */
export const capturePermission = async (): Promise<CapturePermission> => {
  if (Capacitor.isNativePlatform() && safeGetItem(getBrowserStorage(), STORAGE_KEY) === '1') return 'ready'
  try {
    const states = await Promise.all(['camera', 'microphone'].map(async name =>
      (await navigator.permissions.query({ name: name as PermissionName })).state))
    if (states.includes('denied')) return 'blocked'
    return states.every(state => state === 'granted') ? 'ready' : 'ask'
  } catch {
    // A browser that can't say: find out while someone is here.
    return 'ask'
  }
}

const isStandalone = (): boolean =>
  (navigator as { standalone?: boolean }).standalone === true || window.matchMedia?.('(display-mode: standalone)').matches === true
const isAppleTouch = (): boolean =>
  /iPad|iPhone/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1)

/** Where to undo a refusal, once the browser no longer asks. */
export const blockedCaptureHelp = (): string => {
  if (Capacitor.isNativePlatform()) return 'If nothing is asked, turn on Camera and Microphone for RiseLight in the Settings app.'
  if (isStandalone()) return 'If nothing is asked, close RiseLight completely, open it again, and tap Allow.'
  if (isAppleTouch()) return 'If nothing is asked, tap the page button beside the address, then Website Settings, and set Camera and Microphone to Allow. Then reload.'
  return 'If nothing is asked, allow the camera and microphone for this site in the browser, then reload.'
}

/**
 * Safari deletes what a website saved once it has gone seven days of use
 * without a tap on it, this nursery's identity included. Home Screen apps are
 * exempt, and keep their data apart, so it has to be added before setting up.
 * https://webkit.org/tracking-prevention/
 */
export const shouldUseHomeScreen = (): boolean => !Capacitor.isNativePlatform() && isAppleTouch() && !isStandalone()
