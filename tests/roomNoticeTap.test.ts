// @vitest-environment happy-dom
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { ref } from 'vue'

const phone = vi.hoisted(() => ({ platform: 'ios', tap: null as null | ((event: object) => Promise<void>), fails: false }))
vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => phone.platform !== 'web', isPluginAvailable: () => false, getPlatform: () => phone.platform }, registerPlugin: () => ({}) }))
vi.mock('@capacitor/push-notifications', () => ({ PushNotifications: {
  addListener: async (_name: string, tap: typeof phone.tap) => {
    if (phone.fails) throw new Error('not implemented')
    phone.tap = tap
  }
} }))
const credential = ref<Record<string, string> | null>(null)
vi.mock('../composables/useMonitorCredential', () => ({ useMonitorCredential: () => ({ credential, ready: ref(true), error: ref(null), load: async () => undefined }) }))
const { getNurseries } = vi.hoisted(() => ({ getNurseries: vi.fn() }))
const viewer = vi.hoisted(() => ({ connect: vi.fn(async () => undefined), switchNursery: vi.fn(async () => undefined) }))
const state = ref('connected')
const nurseryId = ref('a')
const loading: { wait?: Promise<void> } = {}
const error = ref<string | null>(null)
vi.mock('../composables/useMonitorViewer', () => ({ useMonitorViewer: () => ({
  credential, credentialReady: ref(true), nurseryId, nurseryName: ref('Attic'), severalNurseries: ref(true), nurseryUnavailable: ref(false), nurseryRemoved: ref(false),
  state, error, muted: ref(false), audioBlocked: ref(false), soundHold: ref(null), soundLevel: async () => .01,
  videoAvailable: ref(true), homeStreaming: ref(false), homeOnly: ref(false), picture: ref('moving'), resumePicture: vi.fn(), soundAvailable: ref(true), nurseryCapture: ref(null),
  nativeAudio: false, nativeStatus: ref(null), nativeError: ref(null), nativeAudioStopped: ref(false), nativeCantStart: ref(false), backgroundSound: ref(true),
  accessRemovedMessage: 'removed', loadCredential: () => loading.wait, disconnect: vi.fn(), setVideoElement: vi.fn(), setAudioElement: vi.fn(), setMuted: vi.fn(),
  soundReceived: async () => ({ bytes: performance.now(), peak: 0.1 }), enableAudio: vi.fn(), leave: vi.fn(), tellRoom: () => false, listenToRoom: vi.fn(),
  talkLine: () => null, talks: ref(null), hush: vi.fn(), ...viewer
}) }))
vi.mock('@zxing/browser', () => ({ BrowserQRCodeReader: class {} }))
vi.mock('../components/monitor/TwoRooms.vue', () => ({ default: { template: '<div data-testid="two-rooms" />' } }))
vi.mock('../utils/monitorApi', async original => ({ ...await original<typeof import('../utils/monitorApi')>(), getNurseries }))

const router = { currentRoute: { value: { path: '/' } }, push: vi.fn(async () => undefined) }
vi.stubGlobal('defineNuxtPlugin', (setup: unknown) => setup)
vi.stubGlobal('useRouter', () => router)
vi.stubGlobal('navigateTo', vi.fn(async () => undefined))

import { noteNoticesOffered } from '../composables/useNoticeSettings'
import { useNurseries } from '../composables/useNurseries'
import { TWO_ROOMS_STORAGE_KEY } from '../composables/useTwoRooms'
import Monitor from '../pages/monitor.vue'
import { MonitorApiError } from '../utils/monitorApi'
import { tappedRoom } from '../utils/roomNotice/tappedRoom'

const BLUE = { id: 'b', displayName: 'Blue room' }
const tapped = (data: object = { nurseryId: 'b' }, actionId = 'tap') => phone.tap!({ actionId, notification: { title: 'Blue room', data } })

const rooms = (...ids: string[]) => ({ homeNurseryId: 'a', nurseries: ids.map(id => ({ id, displayName: id, online: true })) })

beforeEach(() => {
  vi.clearAllMocks()
  localStorage.clear()
  useNurseries().forget()
  getNurseries.mockReset().mockResolvedValue(rooms('a', 'b', 'c'))
  state.value = 'connected'
  nurseryId.value = 'a'
  error.value = null
  phone.platform = 'ios'
  phone.tap = null
  phone.fails = false
  tappedRoom.value = null
  router.currentRoute.value.path = '/'
  credential.value = { deviceId: 'p', secret: 's', role: 'owner', monitorId: 'a', householdId: 'h', displayName: 'Phone' }
})

describe('a tapped notification', () => {
  const start = async () => {
    const { default: plugin } = await import('../plugins/roomNoticeTap.client') as unknown as { default: (nuxt: unknown) => void }
    let mounted = async (): Promise<void> => undefined
    plugin({ hook: (_: string, run: typeof mounted) => { mounted = run } })
    await mounted()
  }

  it('leads to its room, from the light too', async () => {
    await start()
    await tapped()
    expect(tappedRoom.value).toEqual(BLUE)
    expect(router.push).toHaveBeenCalledWith('/monitor/')
  })

  it('stays on the page of the rooms', async () => {
    router.currentRoute.value.path = '/monitor/'
    await start()
    await tapped()
    expect(tappedRoom.value).toEqual(BLUE)
    expect(router.push).not.toHaveBeenCalled()
  })

  it.each<[string, () => Promise<void>]>([
    ['was only dismissed', () => tapped(undefined, 'dismiss')],
    ['names no room', () => tapped({})],
    ['arrived on a nursery', () => { credential.value!.role = 'monitor'; return tapped() }],
    ['arrived on a phone that left its family', () => { credential.value = null; return tapped() }]
  ])('does nothing if it %s', async (_what, happens) => {
    await start()
    await happens()
    expect(tappedRoom.value).toBeNull()
    expect(router.push).not.toHaveBeenCalled()
  })

  it('never takes the page down where it can’t be listened for', async () => {
    phone.fails = true
    await expect(start()).resolves.toBeUndefined()
  })

  it.each(['web', 'android'])('isn’t waited for on %s', async platform => {
    phone.platform = platform
    await start()
    expect(phone.tap).toBeNull()
  })
})

describe('the page of the rooms', () => {
  let page: VueWrapper
  const open = async () => {
    page = mount(Monitor, { global: { stubs: { NuxtLink: { template: '<a><slot /></a>' } } } })
    await flushPromises()
  }
  const bothOnScreen = (...ids: string[]) => localStorage.setItem(TWO_ROOMS_STORAGE_KEY, JSON.stringify({ deviceId: 'p', on: true, rooms: ids.map(id => ({ id, displayName: id })) }))
  const two = () => page.find('[data-testid="two-rooms"]').exists()
  // Two rooms at once is tested as in a browser: the app needs its native sound for it.
  beforeEach(() => { phone.platform = 'web' })
  afterEach(() => page.unmount())

  it('opens as it was left without one', async () => {
    await open()
    expect(viewer.connect).toHaveBeenCalledTimes(1)
    expect(viewer.switchNursery).not.toHaveBeenCalled()
  })

  it('opens the room of the one that started the app, and no other first', async () => {
    tappedRoom.value = BLUE
    await open()
    expect(viewer.switchNursery.mock.calls).toEqual([[BLUE]])
    expect(viewer.connect).not.toHaveBeenCalled()
    expect(tappedRoom.value).toBeNull()
  })

  it('goes to its room while it is open, each time', async () => {
    await open()
    for (const times of [1, 2]) {
      tappedRoom.value = { ...BLUE }
      await flushPromises()
      expect(viewer.switchNursery).toHaveBeenCalledTimes(times)
    }
  })

  it('keeps two rooms on screen if it is about one of them', async () => {
    bothOnScreen('a', 'b')
    tappedRoom.value = BLUE
    await open()
    expect(two()).toBe(true)
    expect(viewer.switchNursery).not.toHaveBeenCalled()
  })

  it('leaves two others for it', async () => {
    bothOnScreen('a', 'c')
    await open()
    expect(two()).toBe(true)
    tappedRoom.value = BLUE
    await flushPromises()
    expect(two()).toBe(false)
    expect(viewer.switchNursery.mock.calls).toEqual([[BLUE]])
  })

  const said = () => page.find('[data-testid="not-opened"]')
  const cannot: [string, () => void][] = [
    ['is gone', () => { getNurseries.mockResolvedValue(rooms('a', 'c')) }],
    ['is refused to it', () => { getNurseries.mockRejectedValue(new MonitorApiError(401, 'no')) }]
  ]
  it.each(cannot)('keeps what is on when the room %s, and says so', async (_what, happens) => {
    await open()
    happens()
    viewer.connect.mockClear()
    tappedRoom.value = BLUE
    await flushPromises()
    expect(viewer.switchNursery).not.toHaveBeenCalled()
    expect(viewer.connect).not.toHaveBeenCalled()
    expect(said().text()).toBe('This phone can’t open Blue room any more.')
  })

  it.each(cannot)('keeps two rooms on screen when the room %s', async (_what, happens) => {
    bothOnScreen('a', 'c')
    await open()
    happens()
    tappedRoom.value = BLUE
    await flushPromises()
    expect(two()).toBe(true)
    expect(said().exists()).toBe(true)
  })

  it.each(cannot)('opens as it was left when the app was started for a room that %s', async (_what, happens) => {
    happens()
    tappedRoom.value = BLUE
    await open()
    expect(viewer.switchNursery).not.toHaveBeenCalled()
    expect(viewer.connect).toHaveBeenCalledTimes(1)
    expect(said().exists()).toBe(true)
  })

  it('says only that it is signed out on a phone that is', async () => {
    getNurseries.mockRejectedValue(new MonitorApiError(401, 'no'))
    error.value = 'removed'
    tappedRoom.value = BLUE
    await open()
    expect(viewer.connect).toHaveBeenCalledTimes(1)
    expect(said().exists()).toBe(false)
  })

  const noAnswer: [string, () => void][] = [
    ['without internet', () => { getNurseries.mockRejectedValue(new Error('offline')) }],
    ['when our server has trouble', () => { getNurseries.mockRejectedValue(new MonitorApiError(503, 'no')) }],
    ['when no answer comes', () => { getNurseries.mockReturnValue(new Promise(() => undefined)) }]
  ]
  it.each(noAnswer.flatMap(([what, happens]) => ['connected', 'reconnecting', 'two rooms'].map(on => [what, on, happens] as const)))('%s, keeps what is on (%s), and says so', async (_what, on, happens) => {
    vi.useFakeTimers()
    onTestFinished(() => { vi.useRealTimers() })
    state.value = on === 'two rooms' ? 'disabled' : on
    if (on === 'two rooms') bothOnScreen('a', 'c')
    page = mount(Monitor, { global: { stubs: { NuxtLink: { template: '<a><slot /></a>' } } } })
    await vi.advanceTimersByTimeAsync(1)
    happens()
    viewer.connect.mockClear()
    tappedRoom.value = BLUE
    await vi.advanceTimersByTimeAsync(5_000)
    expect(viewer.switchNursery).not.toHaveBeenCalled()
    expect(viewer.connect).not.toHaveBeenCalled()
    expect(two()).toBe(on === 'two rooms')
    expect(said().text()).toBe('Couldn’t open Blue room. Check your connection.')
  })

  it('asks nothing about the room that is on', async () => {
    await open()
    nurseryId.value = 'b'
    getNurseries.mockClear().mockRejectedValue(new MonitorApiError(401, 'no'))
    tappedRoom.value = BLUE
    await flushPromises()
    expect(getNurseries).not.toHaveBeenCalled()
    expect(said().exists()).toBe(false)
    expect(viewer.switchNursery.mock.calls).toEqual([[BLUE]])
  })

  it('leaves a room chosen by hand while it still asks', async () => {
    await open()
    let answer = (_list: object): void => undefined
    getNurseries.mockReturnValue(new Promise(resolve => { answer = resolve }))
    tappedRoom.value = BLUE
    await flushPromises()
    nurseryId.value = 'c'
    answer(rooms('a', 'b', 'c'))
    await flushPromises()
    expect(viewer.switchNursery).not.toHaveBeenCalled()
    expect(said().exists()).toBe(false)
  })

  it('opens as it was left when a second tap, while the app starts, is for a room that is gone', async () => {
    vi.useFakeTimers()
    onTestFinished(() => { vi.useRealTimers() })
    state.value = 'disabled'
    getNurseries.mockImplementation(() => new Promise(resolve => { setTimeout(() => resolve(rooms('a', 'c')), 1_000) }))
    tappedRoom.value = { id: 'c', displayName: 'Attic' }
    page = mount(Monitor, { global: { stubs: { NuxtLink: { template: '<a><slot /></a>' } } } })
    await vi.advanceTimersByTimeAsync(500)
    tappedRoom.value = BLUE
    await vi.advanceTimersByTimeAsync(4_000)
    expect(viewer.switchNursery).not.toHaveBeenCalled()
    expect(viewer.connect).toHaveBeenCalledTimes(1)
    expect(said().text()).toBe('This phone can’t open Blue room any more.')
  })

  it.each(noAnswer)('connects to the room all the same %s, with nothing on', async (_what, happens) => {
    vi.useFakeTimers()
    onTestFinished(() => { vi.useRealTimers() })
    happens()
    state.value = 'disabled'
    tappedRoom.value = BLUE
    page = mount(Monitor, { global: { stubs: { NuxtLink: { template: '<a><slot /></a>' } } } })
    await vi.advanceTimersByTimeAsync(4_000)
    // Nothing is, while it still waits for the answer.
    if (!viewer.switchNursery.mock.calls.length) expect(page.text()).toContain('Connecting')
    await vi.advanceTimersByTimeAsync(1_000)
    expect(viewer.switchNursery.mock.calls).toEqual([[BLUE]])
  })

  it('waits for its rooms to be open, so that no other opens after it', async () => {
    let loaded = (): void => undefined
    loading.wait = new Promise(resolve => { loaded = resolve })
    onTestFinished(() => { loading.wait = undefined })
    page = mount(Monitor, { global: { stubs: { NuxtLink: { template: '<a><slot /></a>' } } } })
    tappedRoom.value = BLUE
    await flushPromises()
    expect(viewer.switchNursery).not.toHaveBeenCalled()
    loaded()
    await flushPromises()
    expect(viewer.switchNursery.mock.calls).toEqual([[BLUE]])
    expect(viewer.connect).not.toHaveBeenCalled()
  })

  it('has the alerts row under ••• only where our server offers them, and its sheet closes for a tapped alert', async () => {
    onTestFinished(() => noteNoticesOffered({ deviceId: 'p' }, false))
    phone.platform = 'ios'
    await open()
    const row = () => page.find('[data-testid="open-notices"]')
    await page.get('.watch__more').trigger('click')
    expect(row().exists()).toBe(false)
    noteNoticesOffered({ deviceId: 'p' }, true)
    await flushPromises()
    await row().trigger('click')
    expect(page.find('[data-testid="notice-settings"]').exists()).toBe(true)
    expect(row().exists()).toBe(false)
    tappedRoom.value = BLUE
    await flushPromises()
    expect(page.find('[data-testid="notice-settings"]').exists()).toBe(false)
  })

  it('goes by the last of two that are tapped quickly', async () => {
    await open()
    const answers: ((list: object) => void)[] = []
    getNurseries.mockImplementation(() => new Promise(resolve => { answers.push(resolve) }))
    tappedRoom.value = { id: 'c', displayName: 'Attic' }
    await flushPromises()
    tappedRoom.value = BLUE
    await flushPromises()
    for (let at = 0; at < 2; at++) {
      answers[at]?.(rooms('a', 'b', 'c'))
      await flushPromises()
    }
    await vi.waitFor(() => { answers.at(-1)!(rooms('a', 'b', 'c')); expect(viewer.switchNursery.mock.calls).toEqual([[BLUE]]) }, 8_000)
  }, 10_000)
})
