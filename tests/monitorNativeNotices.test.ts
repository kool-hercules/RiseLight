// @vitest-environment happy-dom
import { mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'
import type { NativeMonitorAudioStatus } from '../utils/nativeMonitorAudio'

// The monitor page's warnings for iOS native audio states that would
// otherwise stop monitoring without the parent knowing.
const viewer = vi.hoisted(() => ({
  native: true,
  state: 'connected',
  status: null as NativeMonitorAudioStatus | null,
  stopped: false, removed: false, error: null as string | null, nativeError: null as string | null
}))

vi.mock('@zxing/browser', () => ({ BrowserQRCodeReader: class {} }))
vi.mock('../composables/useMonitorFamily', () => ({ useMonitorFamily: () => ({}) }))
vi.mock('../composables/useMonitorViewer', () => ({
  useMonitorViewer: () => ({
    credential: ref({ deviceId: 'v', secret: 's', role: 'viewer', monitorId: 'm', householdId: 'h', displayName: 'Parent' }),
    credentialReady: ref(true),
    nurseryId: ref('m'),
    nurseryName: ref('Nursery'),
    severalNurseries: ref(false),
    nurseryUnavailable: ref(viewer.removed), nurseryRemoved: ref(viewer.removed),
    switchNursery: vi.fn(),
    state: ref(viewer.state),
    error: ref(viewer.error),
    muted: ref(false),
    audioBlocked: ref(false), talks: ref(null), soundHold: ref(null), soundLevel: async () => .01,
    videoAvailable: ref(true), homeStreaming: ref(false), homeOnly: ref(false), picture: ref('moving'), resumePicture: vi.fn(),
    soundAvailable: ref(true),
    nurseryCapture: ref(null),
    nativeAudio: viewer.native,
    nativeStatus: ref(viewer.status),
    nativeError: ref(viewer.nativeError),
    nativeAudioStopped: ref(viewer.stopped), nativeCantStart: ref(false),
    backgroundSound: ref(true),
    accessRemovedMessage: 'removed',
    loadCredential: vi.fn(async () => undefined),
    connect: vi.fn(async () => undefined),
    tellRoom: vi.fn(() => false), listenToRoom: vi.fn(), setVideoElement: vi.fn(),
    setAudioElement: vi.fn(),
    setMuted: vi.fn(),
    setBackgroundSound: vi.fn(),
    soundReceived: async () => ({ bytes: performance.now(), peak: 0.1 }),
    enableAudio: vi.fn()
  })
}))

vi.mock('../utils/monitorApi', async original => ({
  ...await original<typeof import('../utils/monitorApi')>(),
  getNurseries: vi.fn(async () => ({}))
}))

import Monitor from '../pages/monitor.vue'

const status = (overrides: Partial<NativeMonitorAudioStatus> = {}): NativeMonitorAudioStatus => ({
  state: 'connected',
  muted: false,
  nurseryPresent: true,
  alerting: false,
  accessRemoved: false,
  notificationsAllowed: true,
  ...overrides
})

const mountPage = () => mount(Monitor, { global: { stubs: { NuxtLink: { template: '<a><slot /></a>' } } } })
const notice = (wrapper: ReturnType<typeof mountPage>) => wrapper.find('.monitor-audio-notice')
const notificationsWarning = (wrapper: ReturnType<typeof mountPage>) => wrapper.find('[data-testid=notifications-off]')

describe('monitor page native audio notices', () => {
  beforeEach(() => {
    viewer.native = true
    viewer.state = 'connected'
    viewer.status = status()
    Object.assign(viewer, { stopped: false, removed: false, error: null, nativeError: null })
  })

  const PROMISES = /Keeps playing|Rings after|sends? a notification|can hide the notification|watches/
  it.each([undefined, true, false])('promises to go on only while it listens (ring setting: %s)', ring => {
    const setting = ring === undefined ? {} : { lostSoundRing: ring }
    viewer.status = status(setting)
    const healthy = mountPage()
    expect(healthy.get('footer').text()).toMatch(PROMISES)
    expect(healthy.find('[data-testid=not-listening]').exists()).toBe(false)
    healthy.unmount()
    for (const broken of [
      { stopped: true, nativeError: 'Nursery audio could not start', status: status({ ...setting, state: 'stopped', nurseryPresent: false }) },
      { stopped: true, status: status({ ...setting, state: 'stopped', nurseryPresent: false }) },
      { state: 'error', removed: true, error: 'gone' },
      { state: 'error', error: 'removed' }
    ]) {
      Object.assign(viewer, { state: 'connected', stopped: false, removed: false, error: null, nativeError: null, status: status(setting) }, broken)
      const wrapper = mountPage()
      expect(wrapper.get('footer').text()).not.toMatch(PROMISES)
      expect(wrapper.get('[data-testid=not-listening]').text()).toContain('isn’t listening to Nursery')
      wrapper.unmount()
    }
  })

  it('shows nothing while native audio is healthy', () => {
    const wrapper = mountPage()
    expect(notice(wrapper).exists()).toBe(false)
    expect(notificationsWarning(wrapper).exists()).toBe(false)
    wrapper.unmount()
  })

  it('says that the room is loud on its status line, and nowhere else', () => {
    const said = (overrides: Partial<NativeMonitorAudioStatus>) => {
      viewer.status = status(overrides)
      const wrapper = mountPage()
      const label = wrapper.get('.room-strip__status').text()
      const elsewhere = wrapper.text().replace(label, '')
      expect(notice(wrapper).exists()).toBe(Boolean(overrides.alerting))
      expect(elsewhere).not.toMatch(/loud now/i)
      wrapper.unmount()
      return label
    }
    expect(said({ loud: true, loudAlerts: true })).toBe('Loud now')
    expect(said({ loudAlerts: true })).toBe('Live')
    // Still another room's, and a room that is lost.
    expect(said({ loud: true, nurseryId: 'other' })).not.toContain('Loud')
    expect(said({ loud: true, alerting: true })).not.toContain('Loud')
  })

  it('says why audio is paused instead of calling it reconnecting', () => {
    viewer.status = status({ state: 'paused', nurseryPresent: false })
    const wrapper = mountPage()
    expect(notice(wrapper).text()).toBe('Audio paused: Background sound is off')
    wrapper.unmount()
  })

  it('still reports reconnecting for a real reconnect', () => {
    viewer.status = status({ state: 'reconnecting', nurseryPresent: false })
    const wrapper = mountPage()
    expect(notice(wrapper).text()).toBe('Audio reconnecting')
    wrapper.unmount()
  })

  it('warns when notifications are off, with where to turn them on', () => {
    viewer.status = status({ notificationsAllowed: false })
    const wrapper = mountPage()
    const warning = notificationsWarning(wrapper)
    expect(warning.exists()).toBe(true)
    expect(warning.attributes('role')).toBe('status')
    expect(warning.text()).toContain("can't warn you if the monitor stops")
    expect(warning.text()).toContain('Settings > Notifications > RiseLight')
    wrapper.unmount()
  })

  it('says plainly when iOS keeps it from the home Wi-Fi, and that it still plays', async () => {
    viewer.status = status({ localNetworkBlocked: true, lostSoundRing: false })
    const wrapper = mountPage()
    await wrapper.get('[data-testid=ring-line]').trigger('click')
    expect(wrapper.text()).toContain('plays through the internet instead')
    expect(wrapper.text()).toContain('turn on Local Network in Settings > Apps > RiseLight')
    expect(notice(wrapper).exists()).toBe(false)
    wrapper.unmount()
  })

  it('says once, not twice, that nothing would alert anyone', () => {
    viewer.status = status({ notificationsAllowed: false, notifications: 'off', lostSoundRing: false })
    const wrapper = mountPage()
    expect(wrapper.find('[data-testid=alerts-nobody]').exists()).toBe(true)
    expect(notificationsWarning(wrapper).exists()).toBe(false)
    wrapper.unmount()
  })

  it('drops the notifications warning once native audio has stopped', () => {
    viewer.status = status({ state: 'stopped', notificationsAllowed: false })
    const wrapper = mountPage()
    expect(notificationsWarning(wrapper).exists()).toBe(false)
    wrapper.unmount()
  })

  it('treats a build that does not report notifications as allowed', () => {
    const { notificationsAllowed: _, ...older } = status()
    viewer.status = older
    const wrapper = mountPage()
    expect(notificationsWarning(wrapper).exists()).toBe(false)
    wrapper.unmount()
  })

  it('leaves the notifications warning to the access-removed screen once refused', () => {
    viewer.state = 'error'
    viewer.status = status({ state: 'stopped', accessRemoved: true, notificationsAllowed: false })
    const wrapper = mountPage()
    expect(notificationsWarning(wrapper).exists()).toBe(false)
    wrapper.unmount()
  })

  it('never shows native warnings on the web', () => {
    viewer.native = false
    viewer.status = status({ state: 'paused', notificationsAllowed: false })
    const wrapper = mountPage()
    expect(notice(wrapper).exists()).toBe(false)
    expect(notificationsWarning(wrapper).exists()).toBe(false)
    wrapper.unmount()
  })
})
