// @vitest-environment happy-dom
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'

// The monitor page with its real viewers, one per room; only LiveKit, the
// server and Web Audio are made up.

vi.mock('@capacitor/core', () => ({
  Capacitor: { getPlatform: () => 'web', isNativePlatform: () => false, isPluginAvailable: () => false },
  registerPlugin: () => ({})
}))
vi.mock('@zxing/browser', () => ({ BrowserQRCodeReader: class {} }))

const liveKit = vi.hoisted(() => {
  class FakeRoom {
    static all: FakeRoom[] = []
    token = ''
    left = false
    handlers = new Map<string, ((...args: unknown[]) => void)[]>()
    remoteParticipants = new Map()
    connect = async (_url: string, token: string) => { this.token = token }
    disconnect = async () => { this.left = true }
    startAudio = async () => undefined
    constructor(public options: unknown) { FakeRoom.all.push(this) }
    on(event: string, handler: (...args: unknown[]) => void) {
      this.handlers.set(event, [...(this.handlers.get(event) ?? []), handler])
      return this
    }
    emit(event: string, ...args: unknown[]) { for (const handler of this.handlers.get(event) ?? []) handler(...args) }
  }
  return { FakeRoom }
})
vi.mock('livekit-client', () => ({
  Room: liveKit.FakeRoom,
  RoomEvent: {
    TrackPublished: 'trackPublished', TrackSubscribed: 'trackSubscribed', TrackUnsubscribed: 'trackUnsubscribed',
    Reconnecting: 'reconnecting', Reconnected: 'reconnected', Disconnected: 'disconnected'
  },
  DisconnectReason: { CLIENT_INITIATED: 1 },
  Track: { Kind: { Audio: 'audio', Video: 'video' } }
}))

const maya = { id: 'maya', displayName: 'Maya' }
const leo = { id: 'leo', displayName: 'Leo' }
const api = vi.hoisted(() => ({ token: vi.fn(), list: vi.fn() }))
vi.mock('../utils/monitorApi', async original => ({
  ...await original<typeof import('../utils/monitorApi')>(),
  getMediaToken: api.token,
  getNurseries: api.list
}))

const phone = { deviceId: 'phone', secret: 's', role: 'member', monitorId: 'm', householdId: 'h', displayName: 'Phone' }
const credential = ref<typeof phone | null>(phone)
vi.mock('../composables/useMonitorCredential', () => ({
  useMonitorCredential: () => ({ credential, ready: ref(true), error: ref(null), load: async () => undefined, save: vi.fn(), clear: vi.fn() })
}))
vi.mock('../composables/useMonitorFamily', () => ({
  useMonitorFamily: () => ({ busy: ref(false), pending: ref([]), devices: ref([]), error: ref(null), refresh: vi.fn(), forget: vi.fn() })
}))
vi.mock('../composables/useFamilyInvites', () => ({
  useFamilyInvites: () => ({ waitingCount: ref(0), forget: vi.fn() }),
  useFamilyInvitesPolling: vi.fn()
}))
vi.mock('../components/family/FamilyInvites.vue', () => ({ default: { template: '<div />' } }))

/** Web Audio that waits for a tap: resume() never settles, as in Chrome. */
class BlockedContext {
  static loudness = 0.5
  state = 'suspended'
  currentTime = 0
  destination = {}
  onstatechange: (() => void) | null = null
  resume = () => this.state === 'running' ? Promise.resolve() : new Promise<void>(() => undefined)
  close = async () => undefined
  private node(extra = {}) {
    const param = () => ({ value: 0, setTargetAtTime: () => undefined })
    return { connect: () => undefined, disconnect: () => undefined, gain: param(), threshold: param(), knee: param(), ratio: param(), attack: param(), release: param(), ...extra }
  }
  createMediaStreamSource() { return this.node() }
  createGain() { return this.node() }
  createDynamicsCompressor() { return this.node() }
  createWaveShaper() { return this.node() }
  createAnalyser() { return this.node({ fftSize: 0, getFloatTimeDomainData: (samples: Float32Array) => samples.fill(BlockedContext.loudness) }) }
  static last: BlockedContext
  constructor() { BlockedContext.last = this }
  allow() { this.state = 'running'; this.onstatechange?.() }
}

import MonitorPage from '../pages/monitor.vue'
import { forgetRefusedDevicesForTests } from '../composables/useMonitorViewer'
import { NURSERY_CHOICE_STORAGE_KEY, useNurseries } from '../composables/useNurseries'
import { MonitorApiError } from '../utils/monitorApi'

enableAutoUnmount(afterEach)

const wakeLock = { request: vi.fn() }

describe('two rooms with real viewers', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.clearAllMocks()
    localStorage.clear()
    forgetRefusedDevicesForTests()
    useNurseries().forget()
    credential.value = phone
    liveKit.FakeRoom.all = []
    BlockedContext.loudness = 0.5
    api.token.mockImplementation(async (_credential: unknown, _purpose: string, id = 'maya') =>
      ({ token: id, wsUrl: 'wss://test', nursery: id === 'leo' ? leo : maya, nurseryCount: 2 }))
    api.list.mockImplementation(async () => ({ familyName: '', homeNurseryId: 'maya', canManage: true, nurseries: [{ ...maya, online: true }, { ...leo, online: true }] }))
    vi.stubGlobal('AudioContext', BlockedContext)
    vi.stubGlobal('MediaStream', class {})
    wakeLock.request.mockImplementation(async () => Object.assign(new EventTarget(), { release: async () => undefined }))
    Object.defineProperty(navigator, 'wakeLock', { configurable: true, value: wakeLock })
  })
  afterEach(() => {
    Reflect.deleteProperty(navigator, 'wakeLock')
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  const pass = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); await flushPromises() }
  const rooms = () => liveKit.FakeRoom.all.filter(room => !room.left)
  const roomOf = (id: string) => rooms().find(room => room.token === id)!
  const openPage = async () => {
    const page = mount(MonitorPage, { global: { stubs: { NuxtLink: true } } })
    await pass(100)
    return page
  }
  type Page = Awaited<ReturnType<typeof openPage>>
  const press = async (page: Page, label: string) => {
    await page.findAll('button').find(button => button.text() === label)!.trigger('click')
    await pass(100)
  }
  const openTwo = async () => {
    const page = await openPage()
    await press(page, 'See both rooms')
    return page
  }
  const tile = (page: Page, name: string) => page.get(`section[aria-label="${name}"]`)
  const status = (page: Page, name: string) => tile(page, name).get('.room-tile__status').text()

  /** The room's picture and sound arrive. `video.frames` is what the element has shown. */
  const arrive = async (page: Page, name: string) => {
    const element = tile(page, name).get('video').element as HTMLVideoElement
    const video = { frames: 0, moving: true, paused: false, kind: 'video', mediaStreamTrack: {}, attach: vi.fn(), detach: vi.fn() }
    Object.defineProperty(element, 'paused', { get: () => video.paused })
    element.getVideoPlaybackQuality = () => ({ totalVideoFrames: video.moving ? ++video.frames : video.frames }) as VideoPlaybackQuality
    element.play = vi.fn(async () => { video.paused = false })
    const audio = { kind: 'audio', bytes: 0, mediaStreamTrack: {}, attach: vi.fn(), detach: vi.fn(), getReceiverStats: async () => ({ bytesReceived: audio.bytes += 100 }) }
    const room = roomOf(name.toLowerCase())
    room.emit('trackSubscribed', video, { kind: 'video' })
    room.emit('trackSubscribed', audio, { kind: 'audio' })
    return { element, video, audio }
  }

  it('gives each tile its own room, at a picture size that fits, and leaves the single one', async () => {
    const page = await openPage()
    const single = roomOf('maya')
    expect(single.options).toEqual({ adaptiveStream: true })
    await press(page, 'See both rooms')
    expect(single.left).toBe(true)
    expect(rooms().map(room => room.token).sort()).toEqual(['leo', 'maya'])
    for (const room of rooms()) expect(room.options).toEqual({ adaptiveStream: { pixelDensity: 1 } })
    const { element, video } = await arrive(page, 'Leo')
    expect(video.attach).toHaveBeenCalledWith(element)
    await press(page, 'One room')
    expect(rooms()).toHaveLength(1)
  })

  it('says at once that sound waits for a tap, and checks no microphone until then', async () => {
    const page = await openTwo()
    await arrive(page, 'Maya')
    await arrive(page, 'Leo')
    await flushPromises()
    expect(tile(page, 'Maya').get('.room-tile__sound').text()).toBe('Tap to hear')
    expect(page.find('.two-rooms__unblock').exists()).toBe(true)
    // An audio context that isn't running measures nothing, whatever it returns.
    await pass(15_000)
    expect(status(page, 'Maya')).toBe('Microphone not checked')
    BlockedContext.last.allow()
    await pass(1_500)
    expect(status(page, 'Maya')).toBe('Live')
    expect(page.get('.two-rooms__summary').text()).toBe('Hearing Maya and Leo')
    BlockedContext.loudness = 0
    await pass(12_000)
    expect(status(page, 'Maya')).toBe('Microphone is silent')
  })

  it('notices a frozen or paused picture, in its own room only, and plays it again on a tap', async () => {
    const page = await openTwo()
    const { video, element } = await arrive(page, 'Maya')
    await arrive(page, 'Leo')
    BlockedContext.last.allow()
    await pass(3_000)
    expect(status(page, 'Maya')).toBe('Live')
    video.moving = false
    await pass(7_000)
    expect(status(page, 'Maya')).toBe('Picture frozen')
    expect(status(page, 'Leo')).toBe('Live')
    video.moving = true
    await pass(1_500)
    expect(status(page, 'Maya')).toBe('Live')
    video.paused = true
    await pass(1_500)
    expect(status(page, 'Maya')).toBe('Picture frozen')
    await tile(page, 'Maya').get('.room-tile__retry').trigger('click')
    expect(element.play).toHaveBeenCalled()
    await pass(1_500)
    expect(status(page, 'Maya')).toBe('Live')
  })

  it('a removed room leaves the single view\'s own choice alone', async () => {
    const page = await openPage()
    await press(page, 'Leo')
    const choice = localStorage.getItem(NURSERY_CHOICE_STORAGE_KEY)
    expect(choice).toContain('"leo"')
    await press(page, 'See both rooms')
    api.token.mockRejectedValue(new MonitorApiError(410, 'gone', 'nursery_removed', 'Maya'))
    roomOf('maya').emit('disconnected', 5)
    await pass(1_500)
    expect(tile(page, 'Maya').get('[role=alert]').text()).toContain('Maya was removed')
    expect(localStorage.getItem(NURSERY_CHOICE_STORAGE_KEY)).toBe(choice)
  })

  it('closes both rooms when a connection hears that access was lost', async () => {
    const page = await openTwo()
    api.token.mockRejectedValue(new MonitorApiError(401, 'no'))
    roomOf('leo').emit('disconnected', 5)
    await pass(1_500)
    expect(page.find('.room-tile').exists()).toBe(false)
    expect(rooms()).toHaveLength(0)
    expect(page.text()).toContain('This device no longer has access')
  })

  it('and when the half-minute check hears it first', async () => {
    const page = await openTwo()
    api.list.mockRejectedValue(new MonitorApiError(401, 'no'))
    await pass(30_500)
    expect(page.find('.room-tile').exists()).toBe(false)
    expect(rooms()).toHaveLength(0)
    expect(page.text()).toContain('This device no longer has access')
  })

  it('hears it in the single view too', async () => {
    const page = await openPage()
    api.list.mockRejectedValue(new MonitorApiError(401, 'no'))
    await pass(30_500)
    expect(rooms()).toHaveLength(0)
    expect(page.text()).toContain('This device no longer has access')
  })

  it.each([new TypeError('no network'), new MonitorApiError(503, 'down'), new MonitorApiError(403, 'not that')])('keeps watching when that check fails otherwise: %s', async cause => {
    const page = await openTwo()
    api.list.mockRejectedValue(cause)
    await pass(95_000)
    expect(page.findAll('.room-tile')).toHaveLength(2)
    expect(rooms()).toHaveLength(2)
  })

  describe('the screen', () => {
    it('is kept on in both views, and let go on leaving', async () => {
      const release = vi.fn(async () => undefined)
      wakeLock.request.mockImplementation(async () => Object.assign(new EventTarget(), { release }))
      const page = await openTwo()
      expect(wakeLock.request).toHaveBeenCalledTimes(1)
      await pass(5_000)
      expect(page.text()).not.toContain('turn its screen off')
      expect(release).not.toHaveBeenCalled()
      page.unmount()
      await flushPromises()
      expect(release).toHaveBeenCalled()
    })

    it('is asked for again on coming back', async () => {
      const locks: EventTarget[] = []
      wakeLock.request.mockImplementation(async () => { locks.push(Object.assign(new EventTarget(), { release: async () => undefined })); return locks.at(-1) })
      await openPage()
      locks[0].dispatchEvent(new Event('release'))
      document.dispatchEvent(new Event('visibilitychange'))
      await pass(100)
      expect(locks).toHaveLength(2)
    })

    it('says so when the browser refuses, in both views, and a tap asks again', async () => {
      wakeLock.request.mockRejectedValue(new Error('Low Power Mode'))
      const page = await openPage()
      await pass(2_500)
      expect(page.text()).toContain('may turn its screen off by itself')
      await press(page, 'See both rooms')
      expect(page.get('.two-rooms__note').text()).toContain('may turn its screen off by itself')
      wakeLock.request.mockImplementation(async () => Object.assign(new EventTarget(), { release: async () => undefined }))
      await page.get('.room-tile__picture').trigger('click')
      await pass(100)
      expect(page.text()).not.toContain('turn its screen off')
    })
  })
})
