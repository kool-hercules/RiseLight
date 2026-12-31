import { Capacitor } from '@capacitor/core'
import { MonitorAudio, usesNativeMonitorAudio } from './nativeMonitorAudio'
import type { CaptureCheck, CapturePermission } from './nurseryStatus'
import { canRead, getBrowserStorage, safeGetItem, safeSetItem } from './safeStorage'

// Whether the camera and microphone would open with nobody here to tap Allow.
//
// Safari and Home Screen apps forget. After a capture ends, iOS asks again for
// a request made without a tap once 1 minute has passed, and drops the
// permission after 10, unless the site is set to Allow. Worse, for those 10
// minutes the browser answers "granted" either way, across reloads too. So its
// answer counts only once the last capture is longer ago than that.
// https://github.com/WebKit/WebKit/blob/main/Source/WebKit/UIProcess/UserMediaPermissionRequestManagerProxy.cpp
// (hasGrantedRequest, captureStateChanged, watchdogTimerFired)
export const PERMISSION_LAPSES_MS = 11 * 60_000

const STORAGE_KEY = 'riselight-capture-v1'
interface Memory {
  /** It has opened here before. */
  allowed: boolean
  /** They were refused, and haven't both opened since. Outlives what the browser says. */
  refused: boolean
  /** When a camera or microphone was last closed, or the wait started over; null if never. */
  closedAt: number | null
  /** One is open now, or was when the page went away. */
  open: boolean
  /** The permission outlived WebKit's 10 minutes, so it is a lasting one. */
  lasting: boolean
}

const read = (): Memory => {
  try {
    const value = JSON.parse(safeGetItem(getBrowserStorage(), STORAGE_KEY) ?? '{}') as Partial<Memory>
    return {
      allowed: value.allowed === true,
      refused: value.refused === true,
      closedAt: typeof value.closedAt === 'number' ? value.closedAt : null,
      open: value.open === true,
      lasting: value.lasting === true
    }
  } catch {
    return { allowed: false, refused: false, closedAt: null, open: false, lasting: false }
  }
}
let memory: Memory | null = null
const remember = (change: Partial<Memory>): void => {
  memory = { ...(memory ?? recall()), ...change }
  safeSetItem(getBrowserStorage(), STORAGE_KEY, JSON.stringify(memory))
}
// Still "open" from an earlier page: that capture ended when the page did.
const recall = (): Memory => {
  if (memory) return memory
  const stored = read()
  // No answer yet: asked again the next time.
  if (!canRead(getBrowserStorage(), STORAGE_KEY)) return stored
  memory = stored.open ? { ...stored, open: false, closedAt: Date.now() } : stored
  return memory
}
/** Tests reload the page through this seam. */
export const forgetCaptureMemoryForTests = (): void => {
  memory = null
  checkedAt = null
  steadyFrom = null
  notGranted = null
}

/**
 * The iPad's clock, which can be corrected at any moment, and performance.now(),
 * which can't. WebKit's timer goes by the second: both are mach_absolute_time()
 * and stand still while the iPad sleeps, which only makes the wait longer.
 */
export interface Moment { wall: number; steady: number }
const thisMoment = (): Moment => ({ wall: Date.now(), steady: performance.now() })

// An app in the background may stop WebKit's timer, so only time spent awake
// counts. After a gap on either clock, or a reload, the wait starts over.
const AWAKE_GAP_MS = 3 * 60_000
let checkedAt: Moment | null = null
/** When the wait began, on the clock that can't be changed. Null in a new page, where that clock starts over. */
let steadyFrom: number | null = null
const lapsed = (now: Moment): boolean => {
  const { open, closedAt } = recall()
  if (open) return false
  const awake = checkedAt !== null && now.wall - checkedAt.wall < AWAKE_GAP_MS && now.steady - checkedAt.steady < AWAKE_GAP_MS
  checkedAt = now
  // Granted, but no capture on record: there may have been one all the same.
  // Closed in the future: the clock was set back, and only a whole new wait is certain.
  if (!awake || closedAt === null || steadyFrom === null || now.wall < closedAt) {
    remember({ closedAt: now.wall })
    steadyFrom = now.steady
    return false
  }
  return now.wall - closedAt >= PERMISSION_LAPSES_MS && now.steady - steadyFrom >= PERMISSION_LAPSES_MS
}
/** The page was hidden or shown again, however briefly. */
export const captureWaitInterrupted = (): void => { checkedAt = null }

/** One of them opened. */
export const captureOpened = (): void => remember({ allowed: true, open: true })
/** Both opened, which is all that undoes a refusal. */
export const captureWorked = (): void => remember({ refused: false })
export const captureClosed = (): void => {
  if (!recall().open) return
  const { wall, steady } = thisMoment()
  remember({ open: false, closedAt: wall })
  steadyFrom = steady
}
export const captureRefused = (): void => remember({ allowed: false, refused: true, lasting: false })

/** Safari, Home Screen apps and every other browser on iOS. Not Chrome or Edge elsewhere. */
const isWebKit = (): boolean => /AppleWebKit/.test(navigator.userAgent) && !/Chrome|Chromium|Android/.test(navigator.userAgent)

/**
 * Another browser on an iPhone or iPad (Chrome, Edge, Firefox): WebKit inside
 * an app. Safari's own setting that allows a website for good is not there,
 * and Chrome's was still switched off in its source in December 2026
 * (kDomainLevelSitePermissions).
 */
const isOtherBrowserOnIOS = (): boolean => /CriOS|EdgiOS|FxiOS|OPT\/|DuckDuckGo|GSA\//.test(navigator.userAgent)

const IDLE_MS = 60_000
/**
 * The next request will most likely be a question: WebKit asks again once
 * nothing was captured for a minute, unless the website is set to Allow.
 */
export const willAsk = (now = Date.now()): boolean => {
  if (Capacitor.isNativePlatform() || !isWebKit()) return false
  const { open, closedAt, lasting } = recall()
  return !open && !lasting && (closedAt === null || now - closedAt > IDLE_MS)
}

const nativePermission = async (): Promise<CapturePermission> => {
  // The iOS app is asked about once, by the system, which can be asked in turn.
  if (usesNativeMonitorAudio()) {
    const { camera, microphone } = await MonitorAudio.getCapturePermission()
    if (camera === 'denied' || microphone === 'denied') return 'blocked'
    return camera === 'granted' && microphone === 'granted' ? 'ready' : 'ask'
  }
  // The Android app has no such answer.
  return recall().allowed ? 'unsure' : 'ask'
}

/** Which of them the browser last said it wouldn't just open; null where it can't say. */
let notGranted: CaptureCheck['wouldAsk'] | null = null

const askBrowser = async (now: Moment): Promise<CapturePermission> => {
  try {
    if (Capacitor.isNativePlatform()) return await nativePermission()
    const kinds = ['camera', 'microphone'] as const
    const states = await Promise.all(kinds.map(async name =>
      (await navigator.permissions.query({ name: name as PermissionName })).state))
    notGranted = kinds.filter((_, at) => states[at] !== 'granted')
    if (states.includes('denied')) {
      remember({ lasting: false })
      return 'blocked'
    }
    const { allowed, lasting } = recall()
    if (!states.every(state => state === 'granted')) {
      if (lasting) remember({ lasting: false })
      return allowed ? 'unsure' : 'ask'
    }
    if (!isWebKit() || lasting) return 'ready'
    if (!lapsed(now)) return 'unsure'
    remember({ lasting: true })
    return 'ready'
  } catch {
    // A browser that can't say.
    notGranted = null
    return recall().allowed ? 'unsure' : 'ask'
  }
}

/** Never prompts. 'ready' is a promise, so anything less certain is not that. */
export const capturePermission = async (now = thisMoment()): Promise<CapturePermission> => {
  const answer = await askBrowser(now)
  return recall().refused ? 'blocked' : answer
}

const whoAsks = (): CaptureCheck['who'] =>
  !isWebKit() || isOtherBrowserOnIOS() || Capacitor.isNativePlatform() ? 'This browser' : isStandalone() && isAppleTouch() ? 'The iPad' : 'Safari'

/**
 * What can honestly be said while capturePermission() answers 'unsure'. Ask it
 * first: this goes by what it found.
 *
 * WebKit turns "prompt" into "granted" for 10 minutes after a capture, but
 * never Allow into "prompt" (WebPageProxy::queryPermission). So "prompt" is
 * certain: the website isn't on Allow, and no waiting changes that. It can
 * stand for Deny as well as Ask, once WebKit has forgotten the last answer, so
 * neither is ever named. "granted" within those minutes says nothing yet, not
 * even that a parent could watch: see willAsk().
 */
export const lookAtCheck = (now = thisMoment()): CaptureCheck => {
  const who = whoAsks()
  if (Capacitor.isNativePlatform() || !notGranted) return { state: 'unknown', who, wouldAsk: [], left: null }
  // Other browsers on an iPad have no lasting permission to wait for.
  if (notGranted.length || isOtherBrowserOnIOS()) return { state: 'asks', who, wouldAsk: notGranted, left: null }
  const { open, closedAt } = recall()
  // The same moment lapsed() waits for: the later of the two clocks.
  const left = open || closedAt === null || checkedAt === null || steadyFrom === null ? null
    : Math.min(PERMISSION_LAPSES_MS, Math.max(0, closedAt + PERMISSION_LAPSES_MS - now.wall, steadyFrom + PERMISSION_LAPSES_MS - now.steady))
  return { state: 'checking', who, wouldAsk: [], left }
}

/**
 * Whether trying again by itself can't put a question on the screen. An
 * earlier refusal doesn't matter here: where the permission really lasts, it
 * was a passing one.
 */
export const canOpenQuietly = async (kind?: 'audio' | 'video'): Promise<boolean> => {
  const both = await askBrowser(thisMoment()) === 'ready'
  if (both || !kind) return both
  // The other one may be refused while this one is fine.
  const name = kind === 'video' ? 'camera' : 'microphone'
  try {
    if (usesNativeMonitorAudio()) return (await MonitorAudio.getCapturePermission())[name] === 'granted'
    if (Capacitor.isNativePlatform()) return false
    const { state } = await navigator.permissions.query({ name: name as PermissionName })
    return state === 'granted' && (!isWebKit() || recall().lasting)
  } catch {
    return false
  }
}

const isStandalone = (): boolean =>
  (navigator as { standalone?: boolean }).standalone === true || window.matchMedia?.('(display-mode: standalone)').matches === true
const isAppleTouch = (): boolean =>
  /iPad|iPhone/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1)

/** Safari on an iPhone or iPad, whose website settings SafariAllowSteps.vue shows. */
export const hasSafariSteps = (): boolean =>
  !Capacitor.isNativePlatform() && isWebKit() && !isOtherBrowserOnIOS() && isAppleTouch() && !isStandalone()

/** How to get a permission that lasts, or undo a refusal the browser no longer asks about. */
export const captureHelp = (capture: CapturePermission): string | null => {
  if (capture === 'ready') return null
  if (Capacitor.isNativePlatform()) {
    return capture === 'blocked' ? 'If nothing is asked, turn on Camera and Microphone for RiseLight in the Settings app.' : null
  }
  // Neither can be put right here, and why matters more than what to tap.
  if (capture === 'unsure' && asksAgain()) return asksAgain()
  if (isOtherBrowserOnIOS()) {
    return capture === 'blocked' ? 'If nothing is asked, turn on Camera and Microphone for this browser in the Settings app, then reload.' : null
  }
  if (isStandalone() && isAppleTouch()) {
    return capture === 'blocked'
      ? 'If nothing is asked, close RiseLight completely, open it again, and tap Allow.'
      : 'From the Home Screen, the iPad may ask again each time, and somebody here has to tap Allow. The RiseLight iPad app asks only once.'
  }
  if (hasSafariSteps()) {
    return capture === 'blocked' ? 'If nothing is asked, set Camera and Microphone to Allow in Safari’s website settings, then try again.' : null
  }
  if (isWebKit()) {
    return `To make it last, open the Safari menu, choose the settings for ${location.hostname}, and set Camera and Microphone to Allow.`
  }
  return capture === 'blocked' ? 'If nothing is asked, allow the camera and microphone for this site in the browser, then reload.' : null
}

/** Where a phone that scans a code allows the camera, after it was refused. */
const allowCameraWhere = (): string => {
  if (Capacitor.isNativePlatform()) return 'In the phone’s Settings app, find RiseLight and turn on Camera.'
  if (isOtherBrowserOnIOS()) return `In the phone’s Settings app, find ${/CriOS/.test(navigator.userAgent) ? 'Chrome' : 'this browser'} and turn on Camera. Then come back and reload this page.`
  if (hasSafariSteps()) return 'Tap the page button beside the address, then Website Settings if you see it, and set Camera to Allow.'
  if (isStandalone() && isAppleTouch()) return 'Close RiseLight completely, open it again, and tap Allow when it asks.'
  if (isWebKit()) return `Open the Safari menu, choose the settings for ${location.hostname}, and set Camera to Allow.`
  return 'Tap the icon beside the address, then Permissions if you see it, and allow the camera.'
}
/** Why the scanner's camera didn't open, and what to do about it. */
export const scannerProblem = (cause: unknown): string =>
  ['NotAllowedError', 'SecurityError'].includes(String((cause as { name?: unknown } | null | undefined)?.name))
    ? `RiseLight isn’t allowed to use the camera. ${allowCameraWhere()} Then scan again.`
    : 'Could not open the camera. Close other apps that may be using it, then try again.'

/**
 * Why this browser can't be left alone overnight: it asks again whenever the
 * camera has been off for a while, and a parent sees nothing until somebody
 * here taps Allow. Null where that isn't so, or has been put right.
 */
export const asksAgain = (): string | null => {
  if (Capacitor.isNativePlatform()) return null
  const remedy = 'For overnight use, open RiseLight in Safari and set Camera and Microphone to Allow in its Website Settings, or use the RiseLight iPad app. If this iPad is already set up here, tap Set up baby monitor there, scan its code with the phone you watch on, and choose this room.'
  if (isOtherBrowserOnIOS()) return `Not for overnight use: this browser can ask for the camera again each time a parent starts watching, and they see nothing until somebody here taps Allow. ${remedy}`
  if (isStandalone() && isAppleTouch()) return `Not for overnight use: from the Home Screen, the iPad can ask for the camera again each time a parent starts watching, and they see nothing until somebody here taps Allow. ${remedy}`
  return null
}

/**
 * Safari deletes what a website saved once it has gone seven days of use
 * without a tap on it, this nursery's identity included. Home Screen apps are
 * exempt, and keep their data apart, so it has to be added before setting up.
 * https://webkit.org/tracking-prevention/
 */
export const shouldUseHomeScreen = (): boolean => !Capacitor.isNativePlatform() && isAppleTouch() && !isStandalone()
