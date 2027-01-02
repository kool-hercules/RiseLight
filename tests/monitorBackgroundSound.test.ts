// @vitest-environment happy-dom
import { mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'

const viewer = vi.hoisted(() => ({ native: true }))
const setBackgroundSound = vi.hoisted(() => vi.fn())
const backgroundSound = vi.hoisted(() => ({ value: true }))

vi.mock('@zxing/browser', () => ({ BrowserQRCodeReader: class {} }))
vi.mock('../composables/useMonitorFamily', () => ({ useMonitorFamily: () => ({}) }))
vi.mock('../composables/useMonitorViewer', () => ({
  useMonitorViewer: () => ({
    credential: ref({ deviceId: 'v', secret: 's', role: 'viewer', monitorId: 'm', householdId: 'h', displayName: 'Parent' }),
    credentialReady: ref(true),
    nurseryId: ref('m'),
    nurseryName: ref('Nursery'),
    severalNurseries: ref(false),
    nurseryUnavailable: ref(false), nurseryRemoved: ref(false),
    switchNursery: vi.fn(),
    state: ref('connected'),
    error: ref(null),
    muted: ref(false),
    audioBlocked: ref(false), talks: ref(null), soundHold: ref(null), soundLevel: async () => .01,
    videoAvailable: ref(true), homeStreaming: ref(false), homeOnly: ref(false), picture: ref('moving'), resumePicture: vi.fn(),
    soundAvailable: ref(true),
    nurseryCapture: ref(null),
    nativeAudio: viewer.native,
    nativeStatus: ref(null),
    nativeError: ref(null),
    nativeAudioStopped: ref(false), nativeCantStart: ref(false),
    backgroundSound: ref(backgroundSound.value),
    accessRemovedMessage: 'removed',
    loadCredential: vi.fn(async () => undefined),
    connect: vi.fn(async () => undefined),
    tellRoom: vi.fn(() => false), listenToRoom: vi.fn(), setVideoElement: vi.fn(),
    setAudioElement: vi.fn(),
    setMuted: vi.fn(),
    setBackgroundSound,
    soundReceived: async () => ({ bytes: performance.now(), peak: 0.1 }),
    enableAudio: vi.fn()
  })
}))

vi.mock('../utils/monitorApi', async original => ({
  ...await original<typeof import('../utils/monitorApi')>(),
  getNurseries: vi.fn(async () => ({}))
}))

import Monitor from '../pages/monitor.vue'

const mountPage = () => mount(Monitor, { global: { stubs: { NuxtLink: { template: '<a><slot /></a>' } } } })
const openPage = async () => {
  const wrapper = mountPage()
  await wrapper.get('button[aria-label="More"]').trigger('click')
  return wrapper
}
const toggleOf = (wrapper: ReturnType<typeof mountPage>) =>
  wrapper.findAll('button').find(button => button.text().startsWith('Background sound'))

describe('Background sound toggle on the monitor page', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    viewer.native = true
    backgroundSound.value = true
  })

  it('shows only on native iOS, with its explanation', async () => {
    const native = await openPage()
    expect(toggleOf(native)).toBeTruthy()
    expect(native.text()).toContain('keeps playing when you leave the app or lock your phone, alongside other apps')
    expect(native.text()).toContain('plays only while RiseLight is open')
    native.unmount()

    viewer.native = false
    const web = await openPage()
    expect(toggleOf(web)).toBeUndefined()
    expect(web.text()).not.toContain('Background sound')
    web.unmount()
  })

  it('reads On and pressed when enabled, and flips it on click', async () => {
    const wrapper = await openPage()
    const toggle = toggleOf(wrapper)!
    expect(toggle.text()).toBe('Background sound On')
    expect(toggle.attributes('aria-pressed')).toBe('true')
    await toggle.trigger('click')
    expect(setBackgroundSound).toHaveBeenCalledWith(false)
    wrapper.unmount()
  })

  it('reads Off and not pressed when disabled, and turns it on at click', async () => {
    backgroundSound.value = false
    const wrapper = await openPage()
    const toggle = toggleOf(wrapper)!
    expect(toggle.text()).toBe('Background sound Off')
    expect(toggle.attributes('aria-pressed')).toBe('false')
    await toggle.trigger('click')
    expect(setBackgroundSound).toHaveBeenCalledWith(true)
    wrapper.unmount()
  })
})
