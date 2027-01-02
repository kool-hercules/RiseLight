// @vitest-environment happy-dom
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { computed, nextTick, ref, type DefineComponent, type Ref } from 'vue'
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import type { MonitorConnectionState } from '../types/monitor'
import type { NoticesHere } from '../utils/roomNotice/noticeSign'
import type { RoomNow, RoomSays } from '../utils/roomControl/messages'
import type { PhoneLine } from '../utils/roomControl/nursery'

// The page itself, with a made-up camera and microphone: that it passes on what the sign needs to know.
// The words are in noticeSign.test.ts.

const works: NoticesHere = { choice: 'sound', hears: true, sees: null, microphone: true, camera: false, waits: false }
const state = ref<MonitorConnectionState>('connected')
const viewerCount = ref(0)
const noticesHere = ref<NoticesHere>(works)
const no = ref(false)
const direct = ref(false)
const capture = ref('ready')
const phones = ref<object[]>([])
const certainFor = ref<string | null>('h')
let say: (line: PhoneLine, message: unknown) => void = () => undefined
const failed = ref(false)
const noticeSwitch = ref<'on' | 'off' | 'unread' | null>(null)
const turnNotices = vi.fn()
const ownSoundChanged = vi.fn()
const ownLightChanged = vi.fn()
vi.mock('../composables/useMonitorPublisher', () => ({ useMonitorPublisher: () => ({
  state, viewerCount, noticesHere, error: ref(null), cameraFacing: ref('user'), camera: ref({ facing: 'user', can: true }), turnCamera: async () => null, lookForCameras: async () => undefined, publishing: no, direct, directSound: no, capture,
  captureCheck: ref(null), asking: no, failed, cameraOnly: no, cameraRefused: no, noticeSwitch, noticeSwitchForgotten: no, turnNotices, ownSoundChanged, ownLightChanged,
  listenToPhones: (heard: typeof say) => { say = heard }
}) }))
const credential = ref({ deviceId: 'ipad', secret: 's', role: 'monitor', monitorId: 'm', householdId: 'h', displayName: 'Blue room' })
vi.mock('../composables/useMonitorCredential', () => ({ useMonitorCredential: () => ({ credential, ready: ref(true), error: ref(null) }) }))
vi.mock('../composables/useMonitorFamily', () => ({ useMonitorFamily: () => ({
  loaded: ref(true), certainFor, devices: phones, refresh: async () => undefined, forget: () => undefined
}) }))
vi.mock('../composables/useNurserySetUp', () => ({ useNurserySetUp: () => ({ isOpen: computed(() => false), open: async () => undefined }) }))

const devices = vi.hoisted(() => ({ list: ['phone'] }))
vi.mock('../utils/monitorApi', async original => ({ ...await original<object>(), getRoomControl: async () => ({ devices: devices.list }) }))

const chimed = vi.hoisted(() => vi.fn(async () => true))
vi.mock('../composables/useChime', () => ({ useChime: () => ({ prime: async () => true, play: chimed }) }))
let staysOn = ref(false) as Readonly<Ref<boolean>>
const isGliding = ref(false)
vi.mock('../composables/useAmbient', async original => {
  const { useAmbient } = await original<typeof import('../composables/useAmbient')>()
  return { useAmbient: () => ({ ...useAmbient(), isGliding }) }
})
vi.mock('../composables/useWakeLock', () => ({ useWakeLock: (active: typeof staysOn) => { staysOn = active; return { supported: ref(true), held: ref(true) } } }))

import { useSettings } from '../composables/useSettings'
import NightLight from '../components/NightLight.vue'
import ParentControls from '../components/ParentControls.vue'
import Page from '../pages/index.vue'

let page: VueWrapper
const open = (): VueWrapper => mount(Page, { global: { components: { NightLight, ParentControls }, stubs: { SettingsPanel: true, HelpPopover: true } } })
const plate = async (): Promise<string> => {
  await flushPromises()
  return page.get('[data-testid="nameplate"]').text()
}

beforeEach(() => {
  phones.value = [{ id: 'phone', displayName: 'Phone', role: 'owner', revokedAt: null }]
  direct.value = failed.value = false
  state.value = 'connected'
  viewerCount.value = 0
  noticesHere.value = works
  capture.value = 'ready'
  localStorage.setItem('nightlight-settings', JSON.stringify({ version: 3, settings: { monitorEnabled: true, sceneEnabled: false } }))
  useSettings().loadSettings()
  page = open()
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
  noticeSwitch.value = 'unread'
  noticesHere.value = { ...noticesHere.value, offHere: 'unread' }
  expect(await plate()).toMatch(/Camera and microphone are off\..*Alerts are off\. What was saved here can’t be read\./s)
  expect(alerts().text()).toContain('Alerts are off for every phone, because what was saved here can’t be read.')
  await alerts().get('button').trigger('click')
  expect(turnNotices.mock.calls).toEqual([[false], [true], [true]])
})

it.each<[string, () => void]>([
  ['Starting camera…', () => { viewerCount.value = 1 }],
  ['Camera not allowed yet', () => { capture.value = 'ask' }],
  ['No phone linked', () => { phones.value = [] }]
])('without internet, while a phone watches over the home Wi-Fi, "%s" is no title for "it"', async (title, change) => {
  direct.value = true
  state.value = 'offline'
  change()
  const sign = await plate()
  expect(sign).toContain(title)
  expect(sign).toContain('No alerts without a connection. Mic is on.')
  expect(sign).not.toContain('until it’s back')
})

it('a phone that may changes the light, the slider here shows it, and whoever uses that takes over', async () => {
  const said: RoomSays[] = []
  const from = async (device: string, message: object): Promise<RoomSays> => {
    say({ id: device, device, say: reply => { said.push(reply); return true } }, { type: 'control', ...message })
    await flushPromises()
    return said.at(-1)!
  }
  page.unmount()
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 9, 16, 22) })
  onTestFinished(() => { vi.useRealTimers() })
  page = mount(Page, { global: { components: { NightLight }, stubs: { ParentControls: true, SettingsPanel: true, HelpPopover: true } } })
  const { now } = await from('phone', { ask: 'state' }) as { now: RoomNow }
  expect(now.light).toMatchObject({ phase: 'night', level: 20 })
  expect(now.sound).toMatchObject({ playing: null, volume: 50 })
  expect(now.camera).toMatchObject({ facing: 'user', can: true })
  const change = { id: '1', epoch: now.epoch, rev: now.light.rev, part: 'light', set: { level: 30 } }
  expect(await from('sitter', change)).toEqual({ type: 'control', refused: 'access', id: '1' })
  expect(await from('phone', change)).toMatchObject({ now: { light: { level: 30 } }, answer: { id: '1' } })

  page.getComponent(NightLight).vm.$emit('reveal')
  await flushPromises()
  const controls = page.getComponent<DefineComponent>('parent-controls-stub')
  expect(controls.attributes('brightness')).toBe('30')
  controls.vm.$emit('update-brightness', 45)
  await flushPromises()
  expect(said.at(-1)).toMatchObject({ now: { light: { level: 45 } } })
  expect(page.getComponent(NightLight).props('brightness')).toBe(.45)
  const louder = said.at(-1) as { now: RoomNow }
  expect(await from('phone', { id: '2', epoch: now.epoch, rev: louder.now.sound!.rev, part: 'sound', set: { volume: 60 } })).toMatchObject({ now: { sound: { volume: 60 } }, answer: { id: '2' } })
  expect(controls.attributes('volume')).toBe('60')
  controls.vm.$emit('toggle-light')
  await flushPromises()
  expect(said.at(-1)).toMatchObject({ now: { light: { phase: 'inactive', level: null } } })
})

const nightWithPhone = async (time: Date, more: object = {}) => {
  page.unmount()
  vi.useFakeTimers()
  vi.setSystemTime(time)
  onTestFinished(() => { vi.useRealTimers() })
  localStorage.setItem('nightlight-settings', JSON.stringify({ version: 3, settings: { monitorEnabled: true, sceneEnabled: false, chimeEnabled: true, ...more } }))
  useSettings().loadSettings()
  chimed.mockClear()
  page = mount(Page, { global: { components: { NightLight }, stubs: { ParentControls: true, SettingsPanel: true, HelpPopover: true } } })
  const settle = () => vi.advanceTimersByTimeAsync(10)
  const from = async (message: object): Promise<RoomSays> => {
    const said: RoomSays[] = []
    say({ id: 'phone', device: 'phone', say: reply => { said.push(reply); return true } }, { type: 'control', ...message })
    await settle()
    return said.at(-1)!
  }
  return {
    from,
    switchLight: async (on: boolean) => {
      const { now } = await from({ ask: 'state' }) as { now: RoomNow }
      return from({ id: '1', epoch: now.epoch, rev: now.light.rev, part: 'light', set: { on } })
    },
    go: async (later: Date) => { vi.setSystemTime(later); await vi.advanceTimersByTimeAsync(1_100) }
  }
}

it('chimes in the morning, but not while a phone has the light off', async () => {
  for (const off of [false, true]) {
    const room = await nightWithPhone(new Date(2026, 9, 17, 6, 40))
    if (off) expect(await room.switchLight(false)).toMatchObject({ now: { light: { phase: 'inactive' } } })
    await room.go(new Date(2026, 9, 17, 7, 1))
    expect(chimed).toHaveBeenCalledTimes(off ? 0 : 1)
  }
})

it('keeps the screen on after a phone switched the light off, until somebody at the iPad does', async () => {
  const room = await nightWithPhone(new Date(2026, 9, 16, 15), { autoSchedule: false })
  expect(staysOn.value).toBe(false)
  await room.switchLight(true)
  await room.switchLight(false)
  expect(staysOn.value).toBe(true)
  page.getComponent(NightLight).vm.$emit('reveal')
  await vi.advanceTimersByTimeAsync(10)
  const controls = page.getComponent<DefineComponent>('parent-controls-stub')
  for (let time = 0; time < 2; time++) { controls.vm.$emit('toggle-light'); await vi.advanceTimersByTimeAsync(10) }
  expect(staysOn.value).toBe(false)
})

it('forgets who may change the room once the iPad is another family’s', async () => {
  const room = await nightWithPhone(new Date(2026, 9, 16, 22))
  expect(await room.from({ ask: 'state' })).toHaveProperty('now')
  const before = credential.value
  onTestFinished(() => { credential.value = before; devices.list = ['phone'] })
  devices.list = ['another']
  expect(await room.from({ ask: 'state' })).toHaveProperty('now')
  credential.value = { ...before, householdId: 'other' }
  await vi.advanceTimersByTimeAsync(10)
  expect(await room.from({ ask: 'state' })).toEqual({ type: 'control', refused: 'access' })
})

it('what listens and looks here is told of light and sound that a phone changes, until they are there', async () => {
  const { from } = await nightWithPhone(new Date(2026, 9, 16, 22))
  const change = async (part: 'light' | 'sound', set: object) => {
    const { now } = await from({ ask: 'state' }) as { now: RoomNow }
    return from({ id: part, epoch: now.epoch, rev: now[part]!.rev, part, set })
  }
  await vi.advanceTimersByTimeAsync(30_000)
  ownLightChanged.mockClear()
  await change('light', { level: 30 })
  await vi.advanceTimersByTimeAsync(1_000)
  const steps = ownLightChanged.mock.calls.length
  expect(steps).toBeGreaterThanOrEqual(5)
  await vi.advanceTimersByTimeAsync(5_000)
  expect(ownLightChanged.mock.calls.length).toBeGreaterThan(steps)
  ownLightChanged.mockClear()
  await vi.advanceTimersByTimeAsync(30_000)
  expect(ownLightChanged).not.toHaveBeenCalled()
  ownSoundChanged.mockClear()
  await change('sound', { volume: 60 })
  expect(ownSoundChanged).toHaveBeenCalled()
  isGliding.value = true
  await vi.advanceTimersByTimeAsync(100)
  ownSoundChanged.mockClear()
  isGliding.value = false
  await vi.advanceTimersByTimeAsync(100)
  expect(ownSoundChanged).toHaveBeenCalledOnce()
})
