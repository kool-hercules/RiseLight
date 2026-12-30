// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const native = vi.hoisted(() => ({ platform: 'web', answer: { camera: 'granted', microphone: 'granted' } }))
vi.mock('@capacitor/core', () => ({
  Capacitor: {
    getPlatform: () => native.platform,
    isNativePlatform: () => native.platform !== 'web',
    isPluginAvailable: () => native.platform === 'ios'
  },
  registerPlugin: () => ({ getCapturePermission: async () => native.answer })
}))

import {
  asksAgain, canOpenQuietly, captureClosed, captureHelp, captureOpened, capturePermission, captureRefused, captureWaitInterrupted, captureWorked, forgetCaptureMemoryForTests, hasSafariSteps, lookAtCheck, PERMISSION_LAPSES_MS, scannerProblem, willAsk, type Moment
} from '../utils/capturePermission'
import { nurseryStatus } from '../utils/nurseryStatus'

const SAFARI = 'Mozilla/5.0 (iPad; CPU OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1'
const CHROME = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36'
const says = (state: string) => vi.spyOn(navigator.permissions, 'query').mockResolvedValue({ state } as PermissionStatus)
const browser = (agent: string) => vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(agent)
const MINUTE = 60_000
/** Both clocks at a time of day, `set` ms after the iPad's own was put forward. */
const at = (wall: number, set = 0): Moment => ({ wall, steady: performance.now() + wall - set - Date.now() })
/** The page looks once a minute while it is awake. */
const awake = async (from: number, minutes: number, set = 0) => {
  let answer = await capturePermission(at(from, set))
  for (let minute = 1; minute <= minutes; minute++) answer = await capturePermission(at(from + minute * MINUTE, set))
  return answer
}

beforeEach(() => {
  // Both stand still, so that a test's times are exact.
  vi.useFakeTimers({ toFake: ['Date', 'performance'] })
  native.platform = 'web'
  localStorage.clear()
  forgetCaptureMemoryForTests()
  browser(SAFARI)
})
afterEach(() => { vi.useRealTimers() })

describe('Safari and Home Screen apps', () => {
  it('does not believe "granted" until a capture is longer ago than WebKit remembers it', async () => {
    says('granted')
    captureOpened()
    expect(await capturePermission()).toBe('unsure')
    captureClosed()
    const closed = Date.now()
    expect(await awake(closed, 10)).toBe('unsure')
    expect(await awake(closed + 10 * MINUTE, 2)).toBe('ready')
    // Proven: the next parent doesn't start the wait again.
    captureOpened()
    captureClosed()
    expect(await capturePermission()).toBe('ready')
  })

  it('stops being ready when the permission is gone', async () => {
    says('granted')
    expect(await awake(Date.now(), 12)).toBe('ready')
    says('prompt')
    expect(await capturePermission()).toBe('ask')
    captureOpened()
    captureClosed()
    expect(await capturePermission()).toBe('unsure')
    says('denied')
    expect(await capturePermission()).toBe('blocked')
  })

  it('does not count time asleep, or before a reload', async () => {
    says('granted')
    captureOpened()
    captureClosed()
    const closed = Date.now()
    await capturePermission(at(closed))
    expect(await capturePermission(at(closed + 60 * MINUTE))).toBe('unsure')
    forgetCaptureMemoryForTests()
    expect(await capturePermission(at(closed + 120 * MINUTE))).toBe('unsure')
    // The page went away while the camera was open.
    captureOpened()
    forgetCaptureMemoryForTests()
    expect(await capturePermission(at(Date.now() + PERMISSION_LAPSES_MS))).toBe('unsure')
  })

  it('does not believe "granted" with no capture on record either', async () => {
    says('granted')
    expect(await capturePermission()).toBe('unsure')
    expect(await awake(Date.now(), 10)).toBe('unsure')
  })

  it('starts the wait over when the page was hidden, however briefly', async () => {
    says('granted')
    captureOpened()
    captureClosed()
    const closed = Date.now()
    expect(await awake(closed, 10)).toBe('unsure')
    captureWaitInterrupted()
    expect(await awake(closed + 10.1 * MINUTE, 10)).toBe('unsure')
    expect(await awake(closed + 20.1 * MINUTE, 2)).toBe('ready')
  })

  it('says how to make it last', () => {
    // With pictures, on an iPad.
    expect(hasSafariSteps()).toBe(true)
    expect(captureHelp('unsure')).toBeNull()
    expect(captureHelp('blocked')).toContain('website settings')
    expect(captureHelp('ready')).toBeNull()
    browser('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15')
    expect(hasSafariSteps()).toBe(false)
    expect(captureHelp('unsure')).toContain('open the Safari menu')
  })

  it('counts down to the very moment it becomes ready, and starts over when the check does', async () => {
    says('granted')
    captureOpened()
    await capturePermission()
    // Nothing to count while the camera is on.
    expect(lookAtCheck()).toMatchObject({ state: 'checking', who: 'Safari', left: null })
    captureClosed()
    const closed = Date.now()
    const left = async (when: number) => { await capturePermission(at(when)); return lookAtCheck(at(when)).left }
    expect(await left(closed)).toBe(PERMISSION_LAPSES_MS)
    expect(await left(closed + 2 * MINUTE)).toBe(9 * MINUTE)
    // Hidden.
    captureWaitInterrupted()
    expect(await left(closed + 3 * MINUTE)).toBe(11 * MINUTE)
    // Asleep.
    expect(await left(closed + 10 * MINUTE)).toBe(11 * MINUTE)
    // Reloaded.
    forgetCaptureMemoryForTests()
    const from = closed + 11 * MINUTE
    expect(await left(from)).toBe(11 * MINUTE)
    for (let minute = 1; minute <= 10; minute++) expect(await left(from + minute * MINUTE)).toBe((11 - minute) * MINUTE)
    expect(await capturePermission(at(from + PERMISSION_LAPSES_MS - 1))).toBe('unsure')
    expect(lookAtCheck(at(from + PERMISSION_LAPSES_MS - 1)).left).toBe(1)
    expect(await capturePermission(at(from + PERMISSION_LAPSES_MS))).toBe('ready')
  })

  /** Looks every 30 s; the iPad's clock is put forward by `change(seconds)` ms in all. Seconds until Ready. */
  const readyAfter = async (change: (seconds: number) => number): Promise<number> => {
    says('granted')
    captureOpened()
    captureClosed()
    const closed = Date.now()
    for (let seconds = 0; seconds <= 1500; seconds += 30) {
      const set = change(seconds)
      const now = at(closed + seconds * 1000 + set, set)
      const answer = await capturePermission(now)
      if (answer === 'ready') return seconds
      // What it shows is never less than what is really left.
      expect(lookAtCheck(now).left! / 1000, `${seconds} s`).toBeGreaterThanOrEqual(660 - seconds)
    }
    return Infinity
  }

  it.each([
    ['forward once', (seconds: number) => seconds < 60 ? 0 : 100_000],
    ['forward several times', (seconds: number) => Math.min(4, Math.floor(seconds / 60)) * 100_000],
    ['back and then forward again', (seconds: number) => seconds < 60 || seconds >= 240 ? 0 : -100_000],
    ['back at once and then forward', (seconds: number) => seconds < 30 || seconds >= 90 ? 0 : -170_000]
  ])('is not Ready early when the clock goes %s', async (_how, change) => {
    const seconds = await readyAfter(change)
    // WebKit remembers for 600.
    expect(seconds).toBeGreaterThanOrEqual(660)
    expect(seconds).toBeLessThan(Infinity)
  })

  it('shows the minutes of the later clock', async () => {
    says('granted')
    captureOpened()
    captureClosed()
    const closed = Date.now()
    await capturePermission(at(closed))
    const forward = at(closed + MINUTE + 100_000, 100_000)
    await capturePermission(forward)
    expect(lookAtCheck(forward).left).toBe(10 * MINUTE)
    const back = at(closed + 3 * MINUTE - 100_000, -100_000)
    await capturePermission(back)
    expect(lookAtCheck(back).left).toBe(8 * MINUTE + 100_000)
  })

  it('waits longer, never shorter, when the steady clock stood still in a short sleep', async () => {
    says('granted')
    captureOpened()
    captureClosed()
    const closed = Date.now()
    // Asleep for a minute and a half after the first look: too short for a gap.
    await capturePermission(at(closed))
    const asleep = 1.5 * MINUTE
    for (let minute = 2; minute <= 12; minute++) expect(await capturePermission(at(closed + minute * MINUTE, asleep)), `${minute} min`).toBe('unsure')
    expect(await capturePermission(at(closed + 12.5 * MINUTE, asleep))).toBe('ready')
  })

  it('starts the whole wait over after a reload, unless the permission is known to last', async () => {
    says('granted')
    captureOpened()
    captureClosed()
    const closed = Date.now()
    expect(await awake(closed, 10)).toBe('unsure')
    forgetCaptureMemoryForTests()
    // A new page: its steady clock starts at nought.
    const page = (minutes: number): Moment => ({ wall: closed + (10.5 + minutes) * MINUTE, steady: minutes * MINUTE })
    for (let minute = 0; minute < 11; minute++) {
      expect(await capturePermission(page(minute)), `${minute} min`).toBe('unsure')
      expect(lookAtCheck(page(minute)).left).toBe((11 - minute) * MINUTE)
    }
    expect(await capturePermission(page(11))).toBe('ready')
    forgetCaptureMemoryForTests()
    expect(await capturePermission({ wall: closed + 60 * MINUTE, steady: 5 })).toBe('ready')
  })

  it('never counts more than the whole wait when the clock was set back, and still waits all of it', async () => {
    says('granted')
    captureOpened()
    captureClosed()
    const before = Date.now()
    await capturePermission(at(before))
    const day = 24 * 60 * MINUTE
    const now = before - day
    expect(await capturePermission(at(now, -day))).toBe('unsure')
    expect(lookAtCheck(at(now, -day)).left).toBe(PERMISSION_LAPSES_MS)
    expect(await awake(now, 10, -day)).toBe('unsure')
    expect(await capturePermission(at(now + PERMISSION_LAPSES_MS, -day))).toBe('ready')
  })

  it('knows, while Safari still says "granted", that it would ask after a minute', async () => {
    says('granted')
    captureOpened()
    captureClosed()
    const later = Date.now() + 2 * MINUTE
    expect(await awake(Date.now(), 2)).toBe('unsure')
    expect(lookAtCheck(at(later)).state).toBe('checking')
    expect(willAsk(later)).toBe(true)
    expect(nurseryStatus({
      setUp: true, connection: 'connected', viewerCount: 0, publishing: false, phones: 1, error: null, capture: 'unsure', check: lookAtCheck(at(later))
    }).detail).toContain('somebody here may have to tap Allow')
  })

  it('says that Safari would ask only once Safari says so itself, and of what', async () => {
    says('granted')
    captureOpened()
    captureClosed()
    const closed = Date.now()
    // Set to Ask, but Safari still answers "granted" after the capture.
    expect(await awake(closed, 9)).toBe('unsure')
    expect(lookAtCheck(at(closed + 9 * MINUTE)).state).toBe('checking')
    vi.spyOn(navigator.permissions, 'query').mockImplementation(async ({ name }) => ({ state: name === 'microphone' as PermissionName ? 'prompt' : 'granted' }) as PermissionStatus)
    expect(await capturePermission(at(closed + 10 * MINUTE))).toBe('unsure')
    expect(lookAtCheck()).toEqual({ state: 'asks', who: 'Safari', wouldAsk: ['microphone'], left: null })
    // Set to Allow now: the same full wait as always before it says Ready.
    says('granted')
    expect(await capturePermission(at(closed + 20 * MINUTE))).toBe('unsure')
    expect(lookAtCheck(at(closed + 20 * MINUTE))).toMatchObject({ state: 'checking', left: 11 * MINUTE })
    expect(await awake(closed + 20 * MINUTE, 10)).toBe('unsure')
    expect(await capturePermission(at(closed + 31 * MINUTE))).toBe('ready')
  })
})

it('takes other browsers at their word', async () => {
  browser(CHROME)
  says('granted')
  captureOpened()
  captureClosed()
  expect(await capturePermission()).toBe('ready')
})

it.each(['web', 'ios'])('remembers a refusal until both have opened, whatever the system says (%s)', async platform => {
  native.platform = platform
  native.answer = { camera: 'granted', microphone: 'granted' }
  browser(CHROME)
  says('granted')
  captureRefused()
  expect(await capturePermission()).toBe('blocked')
  forgetCaptureMemoryForTests()
  expect(await capturePermission()).toBe('blocked')
  // The camera alone is not enough.
  captureOpened()
  captureClosed()
  expect(await capturePermission()).toBe('blocked')
  captureWorked()
  expect(await capturePermission()).toBe('ready')
})

it('knows only what it saw when the browser cannot say', async () => {
  vi.spyOn(navigator.permissions, 'query').mockRejectedValue(new TypeError('camera'))
  expect(await capturePermission()).toBe('ask')
  captureOpened()
  expect(await capturePermission()).toBe('unsure')
  captureRefused()
  expect(await capturePermission()).toBe('blocked')
})

it('asks iOS itself in the app, whatever worked before', async () => {
  native.platform = 'ios'
  captureOpened()
  captureClosed()
  expect(await capturePermission()).toBe('ready')
  native.answer = { camera: 'denied', microphone: 'granted' }
  expect(await capturePermission()).toBe('blocked')
  native.answer = { camera: 'granted', microphone: 'prompt' }
  expect(await capturePermission()).toBe('ask')
})

it('knows of each device by itself whether trying again can ask anything', async () => {
  const each = (camera: string, microphone: string) => vi.spyOn(navigator.permissions, 'query')
    .mockImplementation(async ({ name }) => ({ state: name === 'camera' as PermissionName ? camera : microphone }) as PermissionStatus)
  const quiet = async () => [await canOpenQuietly('video'), await canOpenQuietly('audio')]
  browser(CHROME)
  each('denied', 'granted')
  expect(await quiet()).toEqual([false, true])
  each('granted', 'prompt')
  expect(await quiet()).toEqual([true, false])
  // Safari says granted when it would ask.
  browser(SAFARI)
  each('granted', 'granted')
  expect(await quiet()).toEqual([false, false])
  native.platform = 'ios'
  native.answer = { camera: 'denied', microphone: 'granted' }
  expect(await quiet()).toEqual([false, true])
})

describe('browsers that ask again', () => {
  const CHROME_IPAD = 'Mozilla/5.0 (iPad; CPU OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/143.0.7499.92 Mobile/15E148 Safari/604.1'
  const CHROME_IPAD_DESKTOP = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/143 Version/11.1.1 Safari/605.1.15'
  const EDGE_IPAD = 'Mozilla/5.0 (iPad; CPU OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 EdgiOS/143.0 Mobile/15E148 Safari/604.1'
  const homeScreen = (on: boolean) => Object.defineProperty(navigator, 'standalone', { configurable: true, value: on })
  afterEach(() => { Reflect.deleteProperty(navigator, 'standalone') })

  it.each([CHROME_IPAD, CHROME_IPAD_DESKTOP, EDGE_IPAD])('says that %s is not for overnight use, and what is', agent => {
    browser(agent)
    expect(asksAgain()).toMatch(/Not for overnight use.*Safari.*Allow.*Website Settings.*app/)
    // Safari's own advice would be wrong there.
    expect(captureHelp('ask') ?? '').not.toContain('Website Settings')
    expect(hasSafariSteps()).toBe(false)
    expect(captureHelp('unsure')).toBe(asksAgain())
  })

  it('counts nothing down where no permission lasts, and can still find out on the Home Screen', async () => {
    says('granted')
    captureOpened()
    captureClosed()
    browser(CHROME_IPAD)
    expect(await capturePermission()).toBe('unsure')
    expect(lookAtCheck()).toEqual({ state: 'asks', who: 'This browser', wouldAsk: [], left: null })
    browser(SAFARI)
    homeScreen(true)
    expect(await capturePermission()).toBe('unsure')
    expect(lookAtCheck()).toMatchObject({ state: 'checking', who: 'The iPad', left: expect.any(Number) })
    expect(hasSafariSteps()).toBe(false)
    homeScreen(false)
    vi.spyOn(navigator.permissions, 'query').mockRejectedValue(new TypeError('camera'))
    expect(await capturePermission()).toBe('unsure')
    expect(lookAtCheck().state).toBe('unknown')
    // The Android app, which can't ask the system.
    native.platform = 'android'
    expect(await capturePermission()).toBe('unsure')
    expect(lookAtCheck()).toMatchObject({ state: 'unknown', who: 'This browser' })
  })

  it('says the same of the Home Screen version, and nothing of Safari, computers or the app', () => {
    homeScreen(true)
    expect(asksAgain()).toContain('Home Screen')
    homeScreen(false)
    expect(asksAgain()).toBeNull()
    browser(CHROME)
    expect(asksAgain()).toBeNull()
    browser(CHROME_IPAD)
    native.platform = 'ios'
    expect(asksAgain()).toBeNull()
  })

  it('expects a question once nothing was captured for a minute, as WebKit does', () => {
    expect(willAsk()).toBe(true)
    captureOpened()
    expect(willAsk()).toBe(false)
    captureClosed()
    expect(willAsk(Date.now() + 30_000)).toBe(false)
    expect(willAsk(Date.now() + 61_000)).toBe(true)
    browser(CHROME)
    expect(willAsk(Date.now() + 61_000)).toBe(false)
  })

  it('tells a phone where to allow the camera for the scanner', () => {
    const refused = Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' })
    homeScreen(false)
    expect(scannerProblem(refused)).toContain('Tap the page button beside the address, then Website Settings if you see it, and set Camera to Allow.')
    homeScreen(true)
    expect(scannerProblem(refused)).toContain('Close RiseLight completely')
    homeScreen(false)
    browser(CHROME_IPAD)
    expect(scannerProblem(refused)).toContain('In the phone’s Settings app, find Chrome and turn on Camera.')
    browser(CHROME)
    expect(scannerProblem(refused)).toContain('Tap the icon beside the address')
    native.platform = 'ios'
    expect(scannerProblem(refused)).toContain('In the phone’s Settings app, find RiseLight and turn on Camera.')
    expect(scannerProblem(new Error('in use'))).toContain('Could not open the camera.')
  })
})
