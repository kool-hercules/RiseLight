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
vi.mock('../composables/useMonitorPublisher', () => ({ useMonitorPublisher: () => ({
  state, viewerCount, noticesHere, error: ref(null), cameraFacing: ref('user'), publishing: no, direct: no, directSound: no, capture: ref('ready'),
  captureCheck: ref(null), asking: no, failed, cameraOnly: no, cameraRefused: no, ownSoundChanged: () => undefined
}) }))
const credential = ref({ deviceId: 'ipad', secret: 's', role: 'monitor', monitorId: 'm', householdId: 'h', displayName: 'Blue room' })
vi.mock('../composables/useMonitorCredential', () => ({ useMonitorCredential: () => ({ credential, ready: ref(true) }) }))
vi.mock('../composables/useMonitorFamily', () => ({ useMonitorFamily: () => ({
  loaded: ref(true), devices: ref([{ id: 'phone', displayName: 'Phone', role: 'owner', revokedAt: null }]), refresh: async () => undefined, forget: () => undefined
}) }))
vi.mock('../composables/useNurserySetUp', () => ({ useNurserySetUp: () => ({ isOpen: computed(() => false), open: async () => undefined }) }))

import NightLight from '../components/NightLight.vue'
import Page from '../pages/index.vue'

let page: VueWrapper
const plate = async (): Promise<string> => {
  await flushPromises()
  return page.get('[data-testid="nameplate"]').text()
}

beforeEach(() => {
  localStorage.setItem('nightlight-settings', JSON.stringify({ version: 3, settings: { monitorEnabled: true, sceneEnabled: false } }))
  page = mount(Page, { global: { components: { NightLight }, stubs: { ParentControls: true, SettingsPanel: true, HelpPopover: true } } })
})
afterEach(() => {
  page.unmount()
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
