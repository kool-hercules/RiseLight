// @vitest-environment happy-dom
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'

const phone = vi.hoisted(() => ({ platform: 'ios', tap: null as null | ((event: object) => Promise<void>), fails: false }))
vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => phone.platform !== 'web', getPlatform: () => phone.platform }, registerPlugin: () => ({}) }))
vi.mock('@capacitor/push-notifications', () => ({ PushNotifications: {
  addListener: async (_name: string, tap: typeof phone.tap) => {
    if (phone.fails) throw new Error('not implemented')
    phone.tap = tap
  }
} }))
const credential = ref<Record<string, string> | null>(null)
vi.mock('../composables/useMonitorCredential', () => ({ useMonitorCredential: () => ({ credential, ready: ref(true), error: ref(null), load: async () => undefined }) }))
const viewer = vi.hoisted(() => ({ connect: vi.fn(async () => undefined), switchNursery: vi.fn(async () => undefined) }))
vi.mock('../composables/useMonitorViewer', () => ({ useMonitorViewer: () => ({
  credential, credentialReady: ref(true), nurseryId: ref('a'), nurseryName: ref('Attic'), severalNurseries: ref(true), nurseryUnavailable: ref(false), nurseryRemoved: ref(false),
  state: ref('connected'), error: ref(null), muted: ref(false), audioBlocked: ref(false), soundHold: ref(null), soundLevel: async () => .01,
  videoAvailable: ref(true), homeStreaming: ref(false), picture: ref('moving'), resumePicture: vi.fn(), soundAvailable: ref(true), nurseryCapture: ref(null),
  nativeAudio: false, nativeStatus: ref(null), nativeError: ref(null), nativeAudioStopped: ref(false), nativeCantStart: ref(false), backgroundSound: ref(true),
  accessRemovedMessage: 'removed', loadCredential: async () => undefined, disconnect: vi.fn(), setVideoElement: vi.fn(), setAudioElement: vi.fn(), setMuted: vi.fn(),
  soundReceived: async () => ({ bytes: performance.now(), peak: 0.1 }), enableAudio: vi.fn(), leave: vi.fn(), ...viewer
}) }))
vi.mock('@zxing/browser', () => ({ BrowserQRCodeReader: class {} }))
vi.mock('../components/monitor/TwoRooms.vue', () => ({ default: { template: '<div data-testid="two-rooms" />' } }))
vi.mock('../utils/monitorApi', async original => ({ ...await original<typeof import('../utils/monitorApi')>(), getNurseries: vi.fn(async () => ({})) }))

const router = { currentRoute: { value: { path: '/' } }, push: vi.fn(async () => undefined) }
vi.stubGlobal('defineNuxtPlugin', (setup: unknown) => setup)
vi.stubGlobal('useRouter', () => router)
vi.stubGlobal('navigateTo', vi.fn(async () => undefined))

import { TWO_ROOMS_STORAGE_KEY } from '../composables/useTwoRooms'
import Monitor from '../pages/monitor.vue'
import { tappedRoom } from '../utils/roomNotice/tappedRoom'

const BLUE = { id: 'b', displayName: 'Blue room' }
const tapped = (data: object = { nurseryId: 'b' }, actionId = 'tap') => phone.tap!({ actionId, notification: { title: 'Blue room', data } })

beforeEach(() => {
  vi.clearAllMocks()
  localStorage.clear()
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
})
