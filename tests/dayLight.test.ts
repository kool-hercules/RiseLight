// @vitest-environment happy-dom
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { computed, ref } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MonitorConnectionState } from '../types/monitor'

// The page in the daytime, when the plan is dark: the one visitor who gets a
// light by itself, and everybody who never does.

const native = vi.hoisted(() => ({ on: false }))
vi.mock('@capacitor/core', async original => {
  const real = await original<typeof import('@capacitor/core')>()
  return { ...real, Capacitor: { ...real.Capacitor, isNativePlatform: () => native.on, getPlatform: () => native.on ? 'ios' : 'web', isPluginAvailable: () => false } }
})
const off = ref(false)
const state = ref<MonitorConnectionState>('connected')
const viewerCount = ref(0)
const direct = ref(false)
vi.mock('../composables/useMonitorPublisher', () => ({ useMonitorPublisher: () => ({
  state, viewerCount, noticesHere: ref({ choice: 'off', hears: null, sees: null, microphone: false, camera: false, waits: false }), error: ref(null), cameraFacing: ref('user'), camera: ref({ facing: 'user', can: true }),
  turnCamera: async () => null, lookForCameras: async () => undefined, publishing: off, direct, directSound: off, capture: ref('ready'), captureCheck: ref(null), asking: off, failed: off,
  cameraOnly: off, cameraRefused: off, noticeSwitch: ref(null), noticeSwitchForgotten: off, turnNotices: vi.fn(), ownSoundChanged: () => undefined, listenToPhones: () => undefined
}) }))
const NURSERY = { deviceId: 'ipad', secret: 's', role: 'monitor', monitorId: 'm', householdId: 'h', displayName: 'Blue room' }
const credential = ref<typeof NURSERY | null>(null)
const ready = ref(true)
const problem = ref<string | null>(null)
vi.mock('../composables/useMonitorCredential', () => ({ useMonitorCredential: () => ({ credential, ready, error: problem }) }))
const family = { loaded: ref(false), certainFor: ref<string | null>(null), devices: ref<object[]>([]), refresh: vi.fn(async () => false), forget: () => undefined }
vi.mock('../composables/useMonitorFamily', () => ({ useMonitorFamily: () => family }))
const openSetUp = vi.hoisted(() => vi.fn(async () => undefined))
vi.mock('../composables/useNurserySetUp', () => ({ useNurserySetUp: () => ({ isOpen: computed(() => false), open: openSetUp }) }))
vi.mock('../composables/useWakeLock', () => ({ useWakeLock: () => ({ supported: ref(true), held: ref(true) }) }))

const PHONE = { id: 'phone', displayName: 'Phone', role: 'owner', revokedAt: null, nurseryNames: ['Another name'] }
const AFTERNOON = new Date(2027, 0, 11, 14)
let page: VueWrapper | null = null

interface Stored { onboarded?: boolean; monitor?: boolean; more?: Record<string, string> }
/** A page load of its own. */
const open = async ({ onboarded = false, monitor, more = {} }: Stored = {}, clear = true) => {
  page?.unmount()
  vi.resetModules()
  if (clear) localStorage.clear()
  if (clear && onboarded) localStorage.setItem('riselight-onboarded', '1')
  if (clear && monitor !== undefined) localStorage.setItem('nightlight-settings', JSON.stringify({ version: 3, settings: { monitorEnabled: monitor, childLock: false } }))
  for (const [key, value] of Object.entries(more)) localStorage.setItem(key, value)
  const { default: Page } = await import('../pages/index.vue')
  const { default: NightLight } = await import('../components/NightLight.vue')
  const { default: ParentControls } = await import('../components/ParentControls.vue')
  const { useFirstVisit } = await import('../composables/useFirstVisit')
  // As the router does, before anything else.
  useFirstVisit().look()
  page = mount(Page, { attachTo: document.body, global: { components: { NightLight, ParentControls }, stubs: { KidScene: true, KidSceneLines: true, SettingsPanel: true, HelpPopover: true, NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' } } } })
  await flushPromises()
  const light = page.getComponent(NightLight)
  return {
    page, first: () => page!.find('[data-testid="first-visit"]').exists(), offered: () => page!.find('.turn-on').exists(),
    lit: () => light.props('isLit') || light.props('isPreview'),
    controls: () => page!.find('[aria-label="Parent controls"]'),
    reveal: async () => { light.vm.$emit('reveal'); await flushPromises() },
    tap: async (name: string) => { await page!.findAll('button').find(button => button.text() === name)!.trigger('click'); await flushPromises() }
  }
}
const noPhones = () => { family.loaded.value = true; family.certainFor.value = 'h'; family.devices.value = [{ id: 'ipad', role: 'monitor', revokedAt: null }, { ...PHONE, revokedAt: '2027-01-01' }] }

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(AFTERNOON)
  sessionStorage.clear()
  native.on = false
  credential.value = null
  ready.value = true
  problem.value = null
  state.value = 'connected'
  viewerCount.value = 0
  direct.value = false
  family.loaded.value = false
  family.certainFor.value = null
  family.devices.value = []
  vi.clearAllMocks()
})
afterEach(() => {
  page?.unmount()
  page = null
  vi.useRealTimers()
})

const settings = () => JSON.parse(localStorage.getItem('nightlight-settings') ?? '{}').settings
const NOT_FIRST: [string, Stored, () => void, boolean][] = [
  // What, what is stored, what else is known, and whether it offers Turn on.
  ['a nursery with a phone', { onboarded: true, monitor: true }, () => { credential.value = NURSERY; noPhones(); family.devices.value = [PHONE] }, false],
  ['a nursery that lost its settings', {}, () => { credential.value = NURSERY }, false],
  ['a nursery whose phones aren’t known', { onboarded: true, monitor: true }, () => { credential.value = NURSERY; state.value = 'offline' }, false],
  ['a nursery whose list is another family’s', { onboarded: true, monitor: true }, () => { credential.value = NURSERY; noPhones(); family.certainFor.value = 'old' }, false],
  ['a nursery somebody watches', { onboarded: true, monitor: true }, () => { credential.value = NURSERY; noPhones(); viewerCount.value = 1 }, false],
  ['a nursery that lost its link', { monitor: true }, () => undefined, false],
  ['a nursery without a phone', { onboarded: true, monitor: true }, () => { credential.value = NURSERY; noPhones() }, true],
  ['a nursery whose set-up was left half done', { onboarded: true, monitor: false, more: { 'riselight-nursery-unfinished-v1': 'ipad' } }, () => { credential.value = NURSERY }, true],
  ['a linked phone', {}, () => { credential.value = { ...NURSERY, role: 'owner' } }, false],
  ['a link that can’t be read', {}, () => { problem.value = 'locked' }, true],
  ['a link that hasn’t answered', {}, () => { ready.value = false }, false],
  ['a light that was used before', { onboarded: true, monitor: false }, () => undefined, false],
  ['a device with a trace of a nursery', { more: { 'riselight-nursery-name-v1': '{}' } }, () => undefined, true],
  ['a device whose offline worker is from before', {}, () => { worker = {} }, true],
  ['a Home Screen icon', {}, () => { standalone = true }, true],
  ['the app', {}, () => { native.on = true }, false],
  ['a nursery without a phone in the app', { onboarded: true, monitor: true }, () => { native.on = true; credential.value = NURSERY; noPhones() }, false]
]
let worker: object | null = null
let standalone = false
beforeEach(() => {
  worker = null
  standalone = false
  Object.defineProperty(navigator, 'serviceWorker', { configurable: true, get: () => ({ controller: worker, addEventListener: () => undefined, removeEventListener: () => undefined }) })
  Object.defineProperty(navigator, 'standalone', { configurable: true, get: () => standalone })
})
afterEach(() => { Reflect.deleteProperty(navigator, 'serviceWorker'); Reflect.deleteProperty(navigator, 'standalone') })

describe('the very first visit in a browser', () => {
  it('is lit at once, whatever the time, without a word about a monitor', async () => {
    for (const hour of [3, 14, 22]) {
      vi.setSystemTime(new Date(2027, 0, 11, hour))
      sessionStorage.clear()
      const { page, first, controls, offered } = await open()
      expect(first()).toBe(true)
      expect(controls().exists()).toBe(false)
      expect(offered()).toBe(false)
      const text = page.get('[data-testid="first-visit"]').text()
      for (const words of ['Your night light is on', 'A warm light for story time.', 'Set tonight’s times', 'How it works', 'Story time preview · Sound off', 'Turn off']) expect(text).toContain(words)
      expect(text).not.toMatch(/monitor|camera|phone/i)
    }
  })

  it('goes on through a reload, and never comes back by itself', async () => {
    await open()
    await vi.advanceTimersByTimeAsync(1_000)
    expect((await open({}, false)).first()).toBe(true)
    sessionStorage.clear()
    const later = await open({}, false)
    expect(later.first()).toBe(false)
    expect(later.lit()).toBe(false)
    expect(later.offered()).toBe(true)
  })

  it.each([
    ['became a nursery in another tab', { 'riselight_riselight-monitor-credential-v1': JSON.stringify(NURSERY) }],
    ['had its monitor switched on in another tab', { 'nightlight-settings': JSON.stringify({ version: 3, settings: { monitorEnabled: true } }) }]
  ])('is over after a reload once this device %s', async (_, stored) => {
    await open()
    await vi.advanceTimersByTimeAsync(1_000)
    for (const [key, value] of Object.entries(stored)) localStorage.setItem(key, value)
    const again = await open({}, false)
    expect(again.first() || again.lit()).toBe(false)
  })

  it('turned off is dark, says when the light comes on, and stays off', async () => {
    const { tap, first, lit, controls } = await open()
    await tap('Turn off')
    expect(first()).toBe(false)
    expect(lit()).toBe(false)
    expect(controls().text()).toContain('Tonight starts at 7:10 PM')
    const again = await open({}, false)
    expect(again.first() || again.lit() || again.offered()).toBe(false)
  })

  it('turned off in the evening is dark too', async () => {
    vi.setSystemTime(new Date(2027, 0, 11, 21))
    const { tap, lit } = await open()
    await tap('Turn off')
    expect(lit()).toBe(false)
  })

  it('saves the times somebody sets, for every day, and nothing before that', async () => {
    const { page, tap, first, controls } = await open()
    await tap('Set tonight’s times')
    const edit = (stage: string) => page.get(`button[data-stage="${stage}"]`).trigger('click')
    await edit('night')
    // happy-dom empties a time outside min and max; browsers keep it.
    for (const limit of ['min', 'max']) page.get('input[type="time"]').element.removeAttribute(limit)
    await page.get('input[type="time"]').setValue('14:00')
    await page.get('form').trigger('submit')
    expect(page.text()).toContain('Choose a bedtime from 3:00 PM to 11:59 PM.')
    expect(first()).toBe(true)
    await page.get('input[type="time"]').setValue('20:00')
    await edit('awake')
    await page.get('input[type="time"]').setValue('06:45')
    await edit('bedtime')
    await page.findAll('input[type="radio"]')[0].trigger('change')
    await vi.advanceTimersByTimeAsync(1_000)
    expect(settings().schedule[3]).toEqual({ okayTime: '07:00', bedtime: '19:30' })
    expect(page.get('[data-stage="bedtime"]').text()).toContain('Skipped')
    await page.get('form').trigger('submit')
    await vi.advanceTimersByTimeAsync(1_000)
    expect(settings().schedule).toEqual(Array.from({ length: 7 }, () => ({ okayTime: '06:45', bedtime: '20:00' })))
    expect(settings()).toMatchObject({ windDownMinutes: 0, childLock: false, monitorEnabled: false })
    expect(first()).toBe(false)
    expect(controls().text()).toContain('8:00 PM')
  })

  const touch = () => {
    document.querySelector('.first__picture')!.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }))
    document.querySelector<HTMLElement>('.first__picture')!.click()
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' }))
  }

  it('that nobody uses goes dark after ten minutes, whatever touches it', async () => {
    const { first, lit } = await open()
    await vi.advanceTimersByTimeAsync(9 * 60_000)
    touch()
    expect(first()).toBe(true)
    await vi.advanceTimersByTimeAsync(61_000)
    expect(first() || lit()).toBe(false)
  })

  it.each(['a tap anywhere', 'Turn on'])('comes back by %s, for ten minutes more each time', async how => {
    const { first, lit, reveal, tap, controls } = await open()
    await vi.advanceTimersByTimeAsync(10 * 60_000 + 1_000)
    for (let times = 0; times < 2; times++) {
      expect(first() || lit()).toBe(false)
      await (how === 'Turn on' ? tap('Turn on') : reveal())
      expect(first()).toBe(true)
      expect(controls().exists()).toBe(false)
      await vi.advanceTimersByTimeAsync(9 * 60_000)
      touch()
      expect(first()).toBe(true)
      await vi.advanceTimersByTimeAsync(61_000)
    }
    expect(first() || lit()).toBe(false)
  })

  it('once dark stays dark through a reload, also after a tap, and a tap still lights it for ten minutes only', async () => {
    await open()
    await vi.advanceTimersByTimeAsync(10 * 60_000 + 1_000)
    for (let times = 0; times < 2; times++) {
      const { first, lit, reveal } = await open({}, false)
      expect(first() || lit()).toBe(false)
      await reveal()
      expect(first()).toBe(true)
    }
    await vi.advanceTimersByTimeAsync(10 * 60_000 + 1_000)
    expect(page!.find('[data-testid="first-visit"]').exists()).toBe(false)
  })

  it.each(['Set tonight’s times', 'How it works'])('stays on once somebody used “%s”', async name => {
    const { first, tap } = await open()
    await tap(name)
    await vi.advanceTimersByTimeAsync(10 * 60_000 + 1_000)
    expect(first()).toBe(true)
  })

  const lock = async () => {
    page!.getComponent({ name: 'NightLight' }).vm.$emit('lock')
    await vi.advanceTimersByTimeAsync(1_000)
    expect(settings().childLock).toBe(true)
  }

  it('gone dark and locked, gives a child only the lamp, and the corner opens the controls', async () => {
    const { first, lit, tap, controls } = await open()
    await vi.advanceTimersByTimeAsync(10 * 60_000 + 1_000)
    await lock()
    await tap('Turn on')
    expect([first(), lit(), controls().exists()]).toEqual([false, true, false])
  })

  it('gone dark and locked, leaves the corner to the controls, also after a reload', async () => {
    const before = await open()
    await vi.advanceTimersByTimeAsync(10 * 60_000 + 1_000)
    await lock()
    await before.reveal()
    expect([before.first(), before.controls().exists()]).toEqual([false, true])
    const { first, reveal, controls } = await open({}, false)
    expect(first()).toBe(false)
    await reveal()
    expect([first(), controls().exists()]).toEqual([false, true])
  })

  it('ends the moment the screen is locked, and a reload doesn’t bring it back', async () => {
    const { first } = await open()
    await lock()
    expect(first()).toBe(false)
    expect((await open({}, false)).first()).toBe(false)
  })

  it('gone dark, is no longer brought back by a tap once this is a nursery', async () => {
    const { first, lit, reveal } = await open()
    await vi.advanceTimersByTimeAsync(10 * 60_000 + 1_000)
    credential.value = NURSERY
    await flushPromises()
    await reveal()
    expect(first() || lit()).toBe(false)
  })

  it('ends the moment this turns out to be a nursery', async () => {
    const { first, lit, controls } = await open()
    credential.value = NURSERY
    await flushPromises()
    expect(first() || lit() || controls().exists()).toBe(false)
  })
})

describe('a dark room stays dark by day', () => {
  it.each(NOT_FIRST)('%s', async (_, stored, set, offers) => {
    set()
    const { lit, first, controls, offered } = await open(stored)
    await vi.advanceTimersByTimeAsync(11 * 60_000)
    expect(lit()).toBe(false)
    expect(first()).toBe(false)
    if (!native.on) expect(controls().exists()).toBe(false)
    expect(offered()).toBe(offers)
  })

  it('storage that refuses to save: dark, and still dark after a reload', async () => {
    const full = { length: 0, key: () => null, getItem: () => null, removeItem: () => undefined, clear: () => undefined, setItem: () => { throw new DOMException('full', 'QuotaExceededError') } }
    const refusing = vi.spyOn(window, 'localStorage', 'get').mockReturnValue(full as never)
    try {
      for (const clear of [true, false]) {
        const { lit, first } = await open({}, clear)
        expect(lit() || first()).toBe(false)
        expect(sessionStorage.length).toBe(0)
      }
    } finally {
      refusing.mockRestore()
    }
  })

  it('a locked nursery without a phone offers nothing a child could tap', async () => {
    credential.value = NURSERY
    noPhones()
    const locked = { 'riselight-lock-default-v2': '1', 'nightlight-settings': JSON.stringify({ version: 3, settings: { monitorEnabled: true, childLock: true } }) }
    const { lit, first, offered } = await open({ onboarded: true, more: locked })
    expect(lit() || first() || offered()).toBe(false)
  })

  it('storage that throws: no light, no intro, and Turn on', async () => {
    const reading = vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => { throw new Error('locked') })
    try {
      const { lit, first, controls, offered } = await open({}, false)
      expect(lit() || first() || controls().exists()).toBe(false)
      expect(offered()).toBe(true)
    } finally {
      reading.mockRestore()
    }
  })

  it('Turn on lights it until somebody turns it off, a reload, or a phone is linked', async () => {
    credential.value = NURSERY
    noPhones()
    const { page, lit, reveal, tap, offered } = await open({ onboarded: true, monitor: true })
    await tap('Turn on')
    expect(lit()).toBe(true)
    expect(offered()).toBe(false)
    await reveal()
    await tap('Off for now')
    expect(lit()).toBe(false)
    page.getComponent({ name: 'ParentControls' }).vm.$emit('close')
    await flushPromises()
    await tap('Turn on')
    family.devices.value = [PHONE]
    await flushPromises()
    expect(lit()).toBe(false)
    family.devices.value = []
    await flushPromises()
    expect(lit()).toBe(false)
    expect((await open({}, false)).lit()).toBe(false)
  })
})

describe('a nursery in a browser that no phone is linked to', () => {
  it('has two ways out in its controls', async () => {
    credential.value = NURSERY
    noPhones()
    const { page, reveal, tap } = await open({ onboarded: true, monitor: true })
    await reveal()
    expect(page.get('[data-testid="unwatched"]').text()).toContain('Just a night light')
    await tap('Set up baby monitor')
    expect(openSetUp).toHaveBeenCalledOnce()
  })

  it('with its monitor off asks who could watch once its controls open', async () => {
    credential.value = NURSERY
    state.value = 'off' as MonitorConnectionState
    const { reveal } = await open({ onboarded: true, monitor: false })
    expect(family.refresh).not.toHaveBeenCalled()
    await reveal()
    expect(family.refresh).toHaveBeenCalledOnce()
  })
})

it('an existing night light keeps its times, lock and settings', async () => {
  const own = { monitorEnabled: false, childLock: true, windDownMinutes: 30, schedule: Array.from({ length: 7 }, (_, day) => ({ okayTime: `06:1${day}`, bedtime: '20:05' })) }
  const { page, first, reveal } = await open({ onboarded: true, more: { 'nightlight-settings': JSON.stringify({ version: 3, settings: own }), 'riselight-lock-default-v2': '1' } })
  expect(first()).toBe(false)
  await reveal()
  // 11 January 2027 is a Monday.
  expect([...page.element.querySelectorAll('[data-stage]')].map(stage => stage.textContent)).toEqual([
    expect.stringContaining('7:35 PM'), expect.stringContaining('8:05 PM'), expect.stringContaining('5:42 AM'), expect.stringContaining('6:12 AM')
  ])
  await vi.advanceTimersByTimeAsync(1_000)
  expect(settings()).toMatchObject(own)
})
