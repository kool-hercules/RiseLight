// @vitest-environment happy-dom
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { computed, ref } from 'vue'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { MonitorConnectionState } from '../types/monitor'
import type { NoticesHere } from '../utils/roomNotice/noticeSign'

// The page itself, with a made-up camera and microphone: that it passes on what the sign needs to know.
// The words are in noticeSign.test.ts.

const works: NoticesHere = { choice: 'sound', hears: true, sees: null, microphone: true, camera: false, waits: false }
const state = ref<MonitorConnectionState>('connected')
const viewerCount = ref(0)
const noticesHere = ref<NoticesHere>(works)
const no = ref(false)
const failed = ref(false)
const noticeSwitch = ref<'on' | 'off' | null>(null)
const turnNotices = vi.fn()
const lookAgainForNoticeSwitch = vi.fn()
vi.mock('../composables/useMonitorPublisher', () => ({ useMonitorPublisher: () => ({
  state, viewerCount, noticesHere, error: ref(null), cameraFacing: ref('user'), publishing: no, direct: no, directSound: no, capture: ref('ready'),
  captureCheck: ref(null), asking: no, failed, cameraOnly: no, cameraRefused: no, noticeSwitch, noticeSwitchForgotten: no, turnNotices, lookAgainForNoticeSwitch, ownSoundChanged: () => undefined
}) }))
const credential = ref({ deviceId: 'ipad', secret: 's', role: 'monitor', monitorId: 'm', householdId: 'h', displayName: 'Blue room' })
vi.mock('../composables/useMonitorCredential', () => ({ useMonitorCredential: () => ({ credential, ready: ref(true) }) }))
vi.mock('../composables/useMonitorFamily', () => ({ useMonitorFamily: () => ({
  loaded: ref(true), devices: ref([{ id: 'phone', displayName: 'Phone', role: 'owner', revokedAt: null }]), refresh: async () => undefined, forget: () => undefined
}) }))
vi.mock('../composables/useNurserySetUp', () => ({ useNurserySetUp: () => ({ isOpen: computed(() => false), open: async () => undefined }) }))

import NightLight from '../components/NightLight.vue'
import ParentControls from '../components/ParentControls.vue'
import Page from '../pages/index.vue'

let page: VueWrapper
const open = (it = Page): VueWrapper => mount(it, { global: { components: { NightLight, ParentControls }, stubs: { SettingsPanel: true, HelpPopover: true } } })
const plate = async (): Promise<string> => {
  await flushPromises()
  return page.get('[data-testid="nameplate"]').text()
}

beforeEach(() => {
  localStorage.setItem('nightlight-settings', JSON.stringify({ version: 3, settings: { monitorEnabled: true, sceneEnabled: false } }))
  page = open()
})
afterEach(() => {
  page.unmount()
  vi.unstubAllGlobals()
  vi.useRealTimers()
  localStorage.clear()
})

it('the sign in the room knows whether somebody is watching, whether our server is reached and what doesn’t work', async () => {
  expect(await plate()).toMatch(/Ready.*Alerts are on for sound\. Mic is on\./s)
  viewerCount.value = 1
  expect(await plate()).toContain('Alerts are paused while someone’s watching. Mic is on.')
  viewerCount.value = 0
  expect(await plate()).toContain('Alerts are on for sound.')
  state.value = 'offline'
  expect(await plate()).toContain('No alerts until it’s back.')
  // Under a title about the camera, "it" would be the camera.
  failed.value = true
  expect(await plate()).toContain('No alerts without a connection.')
  failed.value = false
  state.value = 'asleep'
  noticesHere.value = { ...works, hears: false }
  const silent = await plate()
  expect(silent).toMatch(/Can’t hear the room.*No sound alerts right now\./s)
  expect(silent).not.toContain('Ready')
})

it('the controls turn alerts off and on here, and say nothing of them while no phone wants any', async () => {
  noticesHere.value = works
  await page.getComponent(NightLight).vm.$emit('reveal')
  await flushPromises()
  const alerts = () => page.find('[data-testid="alerts-here"]')
  expect(page.find('[data-testid="monitor-line"]').text()).toContain('Ready')
  expect(alerts().exists()).toBe(false)
  noticeSwitch.value = 'on'
  await flushPromises()
  await alerts().get('button').trigger('click')
  noticeSwitch.value = 'off'
  noticesHere.value = { ...works, choice: 'off', offHere: true, microphone: false }
  expect(await plate()).toMatch(/Camera and microphone are off\..*Alerts are turned off here\./s)
  await alerts().get('button').trigger('click')
  expect(turnNotices.mock.calls).toEqual([[false], [true]])
})

it('reads again whether alerts were turned off here once storage answers', async () => {
  page.unmount()
  vi.useFakeTimers()
  vi.stubGlobal('localStorage', { getItem: () => { throw new Error('locked') }, setItem: () => undefined, removeItem: () => undefined })
  vi.resetModules()
  page = open((await import('../pages/index.vue')).default)
  await vi.advanceTimersByTimeAsync(3_000)
  expect(lookAgainForNoticeSwitch).not.toHaveBeenCalled()
  vi.unstubAllGlobals()
  await vi.advanceTimersByTimeAsync(3_000)
  expect(lookAgainForNoticeSwitch).toHaveBeenCalledTimes(1)
})
