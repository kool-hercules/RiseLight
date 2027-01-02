// @vitest-environment happy-dom
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { computed, defineComponent, ref } from 'vue'
import { LOCKED_WORDS } from '../utils/lockedPhone'

// The monitor page with its real viewers, one per room; only LiveKit, the
// server and Web Audio are made up.

const platform = vi.hoisted(() => ({ name: 'web' }))
/** The iPhone app's native sound. */
const native = vi.hoisted(() => {
  const listeners = new Set<(status: unknown) => void>()
  const playing = { state: 'connected', muted: false, nurseryPresent: true, alerting: false, accessRemoved: false }
  const done = () => vi.fn(async () => undefined)
  return {
    playing,
    start: vi.fn(async (_options: { nurseryId?: string; alongside?: boolean; muted?: boolean }): Promise<object> => playing), stop: done(), recheck: done(), setLightSound: done(), getLevel: vi.fn(async (): Promise<{ level: number | null }> => ({ level: null })), setMuted: done(), setNurseryName: done(),
    setBackgroundAudio: done(), setBoost: done(), setAudioMode: done(),
    addListener: vi.fn(async (_event: string, heard: (status: unknown) => void) => { listeners.add(heard); return { remove: async () => { listeners.delete(heard) } } }),
    emit: (status: unknown) => { for (const heard of [...listeners]) heard(status) }
  }
})
vi.mock('@capacitor/core', () => ({
  Capacitor: {
    getPlatform: () => platform.name,
    isNativePlatform: () => platform.name !== 'web',
    isPluginAvailable: (name: string) => platform.name === 'ios' && name === 'MonitorAudio'
  },
  registerPlugin: () => native
}))
const keepAwake = vi.hoisted(() => ({ keepAwake: vi.fn(async () => undefined), allowSleep: vi.fn(async () => undefined) }))
vi.mock('@capacitor-community/keep-awake', () => ({ KeepAwake: keepAwake }))
vi.mock('@zxing/browser', () => ({ BrowserQRCodeReader: class {} }))

const liveKit = vi.hoisted(() => {
  class FakeRoom {
    static all: FakeRoom[] = []
    token = ''
    left = false
    handlers = new Map<string, ((...args: unknown[]) => void)[]>()
    remoteParticipants = new Map()
    tracks: { audio?: unknown } = {}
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
    Reconnecting: 'reconnecting', Reconnected: 'reconnected', Disconnected: 'disconnected',
    DataReceived: 'data', ParticipantDisconnected: 'participantDisconnected', RoomMetadataChanged: 'metadata'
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

// The home Wi-Fi, for a browser: a room that connects and never sends anything.
const home = vi.hoisted(() => ({ open: vi.fn(), ring: vi.fn(() => () => undefined) }))
vi.mock('../utils/direct/homeRoom', async original => ({ ...await original<typeof import('../utils/direct/homeRoom')>(), openHomeRoom: home.open }))
vi.mock('../utils/roomAlarm', async original => ({ ...await original<typeof import('../utils/roomAlarm')>(), ring: home.ring }))

const phone = { deviceId: 'phone', secret: 's', role: 'member', monitorId: 'm', householdId: 'h', displayName: 'Phone' }
const credential = ref<typeof phone | null>(phone)
const clearCredential = vi.fn()
vi.mock('../composables/useMonitorCredential', () => ({
  useMonitorCredential: () => ({ credential, ready: ref(true), error: ref(null), load: async () => undefined, save: vi.fn(), clear: clearCredential })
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
  get currentTime() { return performance.now() / 1_000 }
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

import { mutedRooms } from '../utils/mutedRooms'
import { setRoomBoost, type ListenBoost } from '../utils/listenBoost'
import MonitorPage from '../pages/monitor.vue'
import { forgetRefusedDevicesForTests } from '../composables/useMonitorViewer'
import type { DeviceCredential } from '../types/monitor'
import { NURSERY_CHOICE_STORAGE_KEY, useNurseries } from '../composables/useNurseries'
import { useKeepAwake } from '../composables/useKeepAwake'
import { MonitorApiError } from '../utils/monitorApi'
import { noteSoundLoss, soundLosses } from '../utils/soundLosses'
import { formatClockTime } from '../utils/time'
import { CAPTURE_TOPIC, encodeCapture, type CaptureReport } from '../utils/nurseryStatus'

// Minutes of made-up time are a lot of real work, and on a busy machine take more
// than the usual 5 seconds. What is checked goes by the made-up clock alone.
vi.setConfig({ testTimeout: 60_000 })

enableAutoUnmount(afterEach)

const wakeLock = { request: vi.fn() }

describe('two rooms with real viewers', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.clearAllMocks()
    platform.name = 'web'
    localStorage.clear()
    forgetRefusedDevicesForTests()
    mutedRooms.clear()
    useNurseries().forget()
    credential.value = phone
    liveKit.FakeRoom.all = []
    BlockedContext.loudness = 0.5
    api.token.mockImplementation(async (_credential: unknown, _purpose: string, id = 'maya') =>
      ({ token: id, wsUrl: 'wss://test', nursery: id === 'leo' ? leo : maya, nurseryCount: 2 }))
    api.list.mockImplementation(async () => ({ familyName: '', homeNurseryId: 'maya', canManage: true, nurseries: [{ ...maya, online: true }, { ...leo, online: true }] }))
    vi.stubGlobal('AudioContext', BlockedContext)
    vi.stubGlobal('MediaStream', class {})
    vi.stubGlobal('navigateTo', vi.fn(async () => undefined))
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
    // Opening asks for the list more than once; the gate spreads that over 5 seconds.
    await pass(5_100)
    return page
  }
  type Page = Awaited<ReturnType<typeof openPage>>
  const press = async (page: Page, label: string) => {
    await page.findAll('button').find(button => button.text() === label || button.attributes('aria-label') === label)!.trigger('click')
    await pass(100)
  }
  const mute = async (page: Page, name: string) => {
    await tile(page, name).get('.room-strip__mute').trigger('click')
    await pass(100)
  }
  const openTwo = async () => {
    const page = await openPage()
    await press(page, 'See both rooms')
    await pass(5_000)
    return page
  }
  const tile = (page: Page, name: string) => page.get(`section[aria-label="${name}"]`)
  /** What is said about its lost sound, at the top of the page. */
  const alertOf = (page: Page, name: string) => page.findAll('[data-testid=room-alert]').find(alert => alert.text().includes(name))
  const status = (page: Page, name: string) => tile(page, name).get('.room-strip__status').text()

  /** The room's picture and sound arrive, in its tile or the single view. `video.frames` is what the element has shown. */
  const arrive = async (page: Page, name: string, place: { get: Page['get'] } = tile(page, name), browser: Partial<HTMLVideoElement> = {}) => {
    const element = place.get('video').element as HTMLVideoElement
    const video = { frames: 0, moving: true, paused: false, kind: 'video', mediaStreamTrack: {}, attach: vi.fn(), detach: vi.fn() }
    Object.defineProperty(element, 'paused', { configurable: true, get: () => video.paused })
    element.getVideoPlaybackQuality = () => ({ totalVideoFrames: video.moving ? ++video.frames : video.frames }) as VideoPlaybackQuality
    element.play = vi.fn(async () => { video.paused = false })
    // Where this browser differs.
    for (const [key, value] of Object.entries(browser)) Object.defineProperty(element, key, { value })
    const audio = { kind: 'audio', bytes: 0, mediaStreamTrack: {}, attach: vi.fn(), detach: vi.fn(), getReceiverStats: async () => ({ bytesReceived: audio.bytes += 100 }) }
    const room = roomOf(name.toLowerCase())
    room.tracks = { audio }
    room.emit('trackSubscribed', video, { kind: 'video' })
    room.emit('trackSubscribed', audio, { kind: 'audio', setSubscribed: vi.fn() })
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
    await press(page, 'Maya')
    expect(rooms()).toHaveLength(1)
  })

  it('says at once that sound waits for a tap, and checks no microphone until then', async () => {
    const page = await openTwo()
    await arrive(page, 'Maya')
    await arrive(page, 'Leo')
    await flushPromises()
    expect(tile(page, 'Maya').find('.room-strip__mute').exists()).toBe(false)
    expect(page.get('[data-testid=tap-to-listen]').text()).toContain('Start listening')
    // An audio context that isn't running measures nothing, whatever it returns.
    await pass(15_000)
    expect(status(page, 'Maya')).toBe('Picture only, no sound yet')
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
    await pass(3_500)
    expect(status(page, 'Maya')).toBe('Live')
    // The browser won't, before a tap.
    const play = element.play
    element.play = vi.fn(async () => { throw new Error('no') })
    video.paused = true
    await pass(1_500)
    expect(status(page, 'Maya')).toBe('Picture frozen')
    element.play = play
    await tile(page, 'Maya').get('.room-picture__retry').trigger('click')
    expect(element.play).toHaveBeenCalled()
    await pass(3_500)
    expect(status(page, 'Maya')).toBe('Live')
  })

  /** All that the page says and does about its rooms, second by second, through a night with everything in it. */
  const night = async (volume: (second: number) => ListenBoost) => {
    setRoomBoost('maya', volume(0))
    const page = await openTwo()
    const { audio } = await arrive(page, 'Maya')
    await arrive(page, 'Leo')
    BlockedContext.last.allow()
    const said: string[] = []
    const watch = async (seconds: number) => {
      for (let i = 0; i < seconds; i++) {
        setRoomBoost('maya', volume(said.length))
        await pass(1_000)
        said.push([status(page, 'Maya'), status(page, 'Leo'), alertOf(page, 'Maya')?.text().replace(/\d+:\d+( [AP]M)?/, ''), page.get('.two-rooms__summary').text(), home.ring.mock.calls.length].join(' | '))
      }
    }
    await watch(5)
    // The quietest room that counts as heard, and then a dead microphone.
    BlockedContext.loudness = 0.0005
    await watch(20)
    BlockedContext.loudness = 0
    await watch(20)
    BlockedContext.loudness = 1
    await watch(15)
    const stats = audio.getReceiverStats
    audio.getReceiverStats = async () => ({ bytesReceived: 100 })
    await watch(140)
    audio.getReceiverStats = stats
    await watch(20)
    page.unmount()
    return said
  }

  it('notices the same at the lowest and the highest volume, and while it changes', async () => {
    localStorage.setItem('riselight-lost-sound-ring-v1', 'on')
    const lowest = await night(() => 'normal')
    home.ring.mockClear()
    liveKit.FakeRoom.all = []
    localStorage.removeItem('riselight-sound-losses-v1')
    const highest = await night(() => 'max')
    expect(highest).toEqual(lowest)
    home.ring.mockClear()
    liveKit.FakeRoom.all = []
    expect(await night(second => second % 2 ? 'max' : 'normal')).toEqual(lowest)
    for (const state of [/^Live/, /^Microphone is silent/, /No sound from Maya since/, /\| [1-9]$/]) expect(lowest.some(line => state.test(line)), String(state)).toBe(true)
  }, 60_000)

  describe('one iPad is off, and another app takes the sound of the room that plays', () => {
    /** One tap, and from then on the page may play. */
    const listening = async () => {
      const page = await openTwo()
      const { video, element, audio } = await arrive(page, 'Maya')
      const context = BlockedContext.last
      context.resume = async () => context.allow()
      await page.get('[data-testid=tap-to-listen]').trigger('click')
      await pass(3_000)
      expect(status(page, 'Maya')).toBe('Live')
      expect(page.find('[data-testid=tap-to-listen]').exists()).toBe(false)
      /** The system pauses the picture with it. */
      const take = () => {
        context.state = 'interrupted'
        video.paused = true
        context.onstatechange?.()
      }
      return { page, context, element, audio, take }
    }

    it('gets both back without a tap', async () => {
      const { page, take } = await listening()
      take()
      await pass(100)
      expect(page.get('[data-testid=tap-to-listen]').text()).toContain('Another app or a call is using this device’s sound')
      expect(page.get('[data-testid=tap-to-listen]').text()).not.toMatch(/tap/i)
      expect(page.find('[data-testid=listening]').exists()).toBe(false)
      expect(page.get('.two-rooms__summary').text()).toBe('Sound is interrupted on this device')
      await pass(6_000)
      expect(status(page, 'Maya')).toBe('Live')
      expect(page.find('[data-testid=tap-to-listen]').exists()).toBe(false)
    })

    it('never looks well while the sound keeps being taken, until it has stayed', async () => {
      const { page, take } = await listening()
      for (let i = 0; i < 6; i++) {
        take()
        await pass(1_000)
        // From the second time on also while it plays for a moment.
        for (let at = 0; at < 3_000 && i; at += 500) {
          expect(page.get('[data-testid=tap-to-listen]').text()).toContain('The sound keeps stopping')
          expect(status(page, 'Maya')).not.toBe('Live')
          await pass(500)
        }
        if (!i) await pass(3_000)
      }
      await pass(9_000)
      expect(status(page, 'Maya')).not.toBe('Live')
      await pass(9_000)
      expect(status(page, 'Maya')).toBe('Live')
    })

    it('lets a room be muted while it plays, however often the sound was stopped', async () => {
      const { page, take } = await listening()
      for (let i = 0; i < 2; i++) { take(); await pass(4_500) }
      expect(page.get('[data-testid=tap-to-listen]').text()).toContain('The sound keeps stopping')
      expect(tile(page, 'Maya').get('.room-strip__mute').attributes('aria-label')).toContain('Mute Maya')
      await mute(page, 'Maya')
      expect(tile(page, 'Maya').get('.room-strip__label').text()).toBe('Muted')
    })

    it.each([
      ['only stops arriving', async () => undefined],
      ['is taken once as well', async (take: () => void) => { take(); await pass(6_000) }],
      ['is taken again and again as well', async (take: () => void) => { for (let i = 0; i < 4; i++) { take(); await pass(8_000) } }]
    ])('tells of a loss at 33 s and rings at 123 s when the sound %s', async (_, also) => {
      localStorage.setItem('riselight-lost-sound-ring-v1', 'on')
      const { page, audio, take } = await listening()
      const from = Date.now()
      audio.getReceiverStats = async () => ({ bytesReceived: audio.bytes })
      const first: Record<string, number> = {}
      const look = () => {
        const at = (Date.now() - from) / 1_000
        if (/No sound from Maya since/.test(alertOf(page, 'Maya')?.text() ?? '')) first.message ??= at
        if (page.find('[aria-label="Stop Maya alarm"]').exists()) first.ring ??= at
      }
      const timer = setInterval(look, 100)
      await also(take)
      while (Date.now() - from < 130_000) await pass(1_000)
      clearInterval(timer)
      // What arrived last came up to a second before; then 3 s in which a pause means nothing.
      expect(first.message).toBeGreaterThan(28)
      expect(first.message).toBeLessThanOrEqual(33.5)
      expect(first.ring).toBeGreaterThan(118)
      expect(first.ring).toBeLessThanOrEqual(123.5)
    })

    it('asks for a tap only once it can’t get it back, and goes on trying', async () => {
      const { page, context, take } = await listening()
      let asked = 0
      context.resume = async () => { asked++ }
      take()
      await pass(3_000)
      expect(page.get('[data-testid=tap-to-listen]').text()).not.toMatch(/tap/i)
      await pass(4_000)
      expect(page.get('[data-testid=tap-to-listen]').text()).toContain('Tap to try again')
      const before = asked
      await pass(60_000)
      expect(asked).toBeGreaterThan(before)
      expect(asked - before).toBeLessThan(10)
    })

    it('says that a room’s sound no longer arrives at 30 s all the same', async () => {
      const { page, context, audio, take } = await listening()
      context.resume = async () => undefined
      take()
      audio.getReceiverStats = async () => ({ bytesReceived: audio.bytes })
      await pass(27_000)
      expect(alertOf(page, 'Maya')?.text()).not.toContain('since')
      await pass(6_000)
      expect(alertOf(page, 'Maya')!.text()).toContain('No sound from Maya since')
      expect(page.get('[data-testid=tap-to-listen]').text()).toContain('Another app or a call')
    })
  })

  it('says in its own tile why an iPad sends nothing, until it does', async () => {
    const page = await openTwo()
    await arrive(page, 'Leo')
    BlockedContext.last.allow()
    await pass(2_000)
    const say = (id: string, report: CaptureReport) => roomOf(id).emit('data', encodeCapture(report), undefined, undefined, CAPTURE_TOPIC)
    say('maya', 'blocked')
    await pass(100)
    expect(status(page, 'Maya')).toBe('Needs camera permission')
    expect(tile(page, 'Maya').get('.room-tile__words').text()).toContain('Maya needs camera permission')
    expect(status(page, 'Leo')).toBe('Live')
    expect(tile(page, 'Leo').find('.room-tile__words').exists()).toBe(false)
    say('maya', 'failed')
    await pass(100)
    expect(status(page, 'Maya')).toBe('Camera or microphone failed')
    // The warning about lost sound is its own, and still comes.
    for (let second = 0; second < 32; second += 3) { say('maya', 'failed'); await pass(3_000) }
    expect(alertOf(page, 'Maya')!.text()).toContain('Nothing heard from Maya since')
    await arrive(page, 'Maya')
    say('maya', 'ready')
    await pass(3_000)
    expect(status(page, 'Maya')).toBe('Live')
    expect(tile(page, 'Maya').find('.room-tile__words').exists()).toBe(false)
  })

  it('forgets what a nursery said once it leaves or goes quiet, and ignores a room that was left', async () => {
    const page = await openTwo()
    const maya = roomOf('maya')
    const say = () => maya.emit('data', encodeCapture('blocked'), undefined, undefined, CAPTURE_TOPIC)
    say()
    await pass(100)
    maya.emit('participantDisconnected', {})
    await pass(100)
    expect(status(page, 'Maya')).toBe('Waiting for the iPad')
    say()
    await pass(11_000)
    expect(status(page, 'Maya')).toBe('Waiting for the iPad')
    await press(page, 'Maya')
    say()
    await pass(100)
    expect(page.text()).not.toContain('needs camera permission')
  })

  it('says when an iPad was last seen, but not that it is off when the list cannot be read', async () => {
    const lastSeenAt = new Date(Date.now() - 5 * 60_000).toISOString()
    api.list.mockImplementation(async () => ({ familyName: '', homeNurseryId: 'maya', canManage: true, nurseries: [{ ...maya, online: false, lastSeenAt }, { ...leo, online: true }] }))
    const page = await openTwo()
    expect(status(page, 'Maya')).toBe('Off · last seen 5 min ago')
    expect(tile(page, 'Maya').get('.room-tile__words').text()).toContain('Last seen 5 min ago')
    api.list.mockRejectedValue(new Error('no network'))
    await pass(61_000)
    expect(status(page, 'Maya')).not.toContain('Off')
    expect(page.text()).not.toContain('Maya is off')
  })

  it('shows a new name in its tile at once, and only there', async () => {
    const page = await openTwo()
    api.list.mockImplementation(async () => ({ familyName: '', homeNurseryId: 'maya', canManage: true, nurseries: [{ ...maya, displayName: 'Zoe', online: true }, { ...leo, online: true }] }))
    roomOf('maya').emit('metadata', JSON.stringify({ displayName: 'Zoe' }))
    await pass(100)
    expect(page.findAll('.room-strip__name').map(name => name.text())).toEqual(['Zoe', 'Leo'])
    expect(page.get('.nursery-switcher').text()).toContain('Zoe')
  })

  it('a removed room leaves the single view\'s own choice alone', async () => {
    const page = await openPage()
    await page.findAll('.nursery-switcher__room').find(room => room.text().startsWith('Leo'))!.trigger('click')
    await pass(100)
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
    // Once may be a passing fault.
    expect(page.findAll('.room-tile')).toHaveLength(2)
    await pass(5_000)
    expect(page.find('.room-tile').exists()).toBe(false)
    expect(rooms()).toHaveLength(0)
    expect(page.text()).toContain('This phone was signed out')
  })

  describe('a refused check of the list', () => {
    const no = () => new MonitorApiError(401, 'no')
    const lost = 'This phone was signed out'

    it('ends both rooms once a second one, seconds later, is refused too', async () => {
      const page = await openTwo()
      api.list.mockRejectedValue(no())
      await pass(60_500)
      expect(page.findAll('.room-tile')).toHaveLength(2)
      await pass(5_000)
      expect(page.find('.room-tile').exists()).toBe(false)
      expect(rooms()).toHaveLength(0)
      expect(page.text()).toContain(lost)
    })

    it('and the single view', async () => {
      const page = await openPage()
      api.list.mockRejectedValue(no())
      await pass(65_500)
      expect(rooms()).toHaveLength(0)
      expect(page.text()).toContain(lost)
    })

    it.each<[string, () => void]>([
      ['the list again', () => undefined],
      ['no network', () => api.list.mockRejectedValueOnce(new TypeError('no network'))],
      ['a server in trouble', () => api.list.mockRejectedValueOnce(new MonitorApiError(503, 'down'))]
    ])('ends nothing by itself: then %s', async (_, then) => {
      const page = await openTwo()
      const watched = rooms()
      const asked = api.list.mock.calls.length
      api.list.mockRejectedValueOnce(no())
      then()
      await pass(59_000)
      expect(api.list.mock.calls.length).toBe(asked)
      await pass(125_000)
      expect(rooms()).toEqual(watched)
      expect(page.findAll('.room-tile')).toHaveLength(2)
      expect(page.text()).not.toContain(lost)
    })

    it('counts from the start again after an answer in between', async () => {
      const page = await openTwo()
      api.list.mockRejectedValueOnce(no())
      await pass(60_500)
      // Somebody's own tap, answered before the second look, which is refused then.
      await useNurseries().refreshNow(phone as DeviceCredential)
      api.list.mockRejectedValueOnce(no())
      await pass(59_000)
      expect(page.findAll('.room-tile')).toHaveLength(2)
      expect(page.text()).not.toContain(lost)
    })

    it('says nothing about a phone that has joined again since', async () => {
      const page = await openPage()
      api.list.mockRejectedValue(no())
      await pass(61_000)
      credential.value = { ...phone, deviceId: 'phone again' }
      await pass(5_000)
      expect(rooms()).toHaveLength(1)
      expect(page.text()).not.toContain(lost)
    })

    describe('in the iPhone app', () => {
      beforeEach(() => { platform.name = 'ios' })

      it('has native look for itself, and ends when native is refused', async () => {
        const page = await openPage()
        api.list.mockRejectedValueOnce(no())
        await pass(70_000)
        expect(native.recheck).not.toHaveBeenCalled()
        api.list.mockRejectedValue(no())
        await pass(66_000)
        expect(native.recheck).toHaveBeenCalled()
        expect(native.stop).not.toHaveBeenCalled()
        expect(rooms()).toHaveLength(1)
        native.emit({ ...native.playing, state: 'stopped', accessRemoved: true })
        await pass(100)
        expect(rooms()).toHaveLength(0)
        expect(page.text()).toContain(lost)
      })

      it('ends by itself when native has stopped and can\'t say', async () => {
        const page = await openPage()
        native.start.mockRejectedValue(new Error('no'))
        onTestFinished(() => { native.start.mockImplementation(async () => native.playing) })
        native.emit({ ...native.playing, state: 'stopped' })
        api.list.mockRejectedValue(no())
        await pass(66_000)
        expect(native.recheck).not.toHaveBeenCalled()
        expect(page.text()).toContain(lost)
      })
    })
  })

  describe('in the iPhone app', () => {
    /** Native's word about one of two rooms. */
    const about = (id: string, extra: object = {}) => ({
      ...native.playing, alongside: true, nurseryId: id, heard: true, heardBefore: true, microphoneSilent: false, notificationsAllowed: true, ...extra
    })
    const lostAt = new Date(2026, 11, 24, 3, 7)
    const lost = { nurseryPresent: false, heard: false, alerting: true, lostSince: lostAt.getTime() }
    const summary = (page: Page) => page.get('.two-rooms__summary').text()
    beforeEach(() => {
      platform.name = 'ios'
      localStorage.removeItem('riselight-monitor-background-sound')
      native.start.mockImplementation(async options => options.alongside ? about(options.nurseryId!, { muted: options.muted }) : native.playing)
    })
    afterEach(() => { native.start.mockImplementation(async () => native.playing) })
    const openBoth = async () => {
      const page = await openTwo()
      await arrive(page, 'Maya')
      await arrive(page, 'Leo')
      await pass(1_500)
      return page
    }
    const starts = () => native.start.mock.calls.map(([options]) => options)

    it('starts each room next to the other, named, after everything before them has stopped', async () => {
      await openBoth()
      expect(native.stop.mock.calls).toEqual([[undefined]])
      const both = starts().filter(options => options.alongside)
      expect(both).toEqual([
        expect.objectContaining({ nurseryId: 'maya', nurseryName: 'Maya', muted: false }),
        expect.objectContaining({ nurseryId: 'leo', nurseryName: 'Leo', muted: false })
      ])
      expect(native.stop.mock.invocationCallOrder[0]).toBeLessThan(native.start.mock.invocationCallOrder.at(-2)!)
    })

    it('says of each room by itself that it is loud, muted here or not, until it is lost', async () => {
      const page = await openBoth()
      native.emit(about('leo', { loud: true }))
      await pass(100)
      expect([status(page, 'Maya'), status(page, 'Leo')]).toEqual(['Live', 'Loud now'])
      expect(alertOf(page, 'Leo')).toBeUndefined()
      const night = () => (page.findComponent({ name: 'TwoRooms' }).vm as unknown as { night: { status: string; well: boolean } }).night
      expect(night()).toMatchObject({ status: 'Loud now: Leo. Hearing Maya and Leo', well: false })
      await tile(page, 'Leo').get('.room-strip__mute').trigger('click')
      await pass(100)
      expect(status(page, 'Leo')).toBe('Loud now · Muted')
      native.emit(about('leo', { ...lost, loud: true }))
      await pass(100)
      expect(status(page, 'Leo')).toBe('No sound arriving')
      expect(night().status).not.toContain('Loud')
    })

    it('goes by what native says of each room, never by the other', async () => {
      const page = await openBoth()
      expect([status(page, 'Maya'), status(page, 'Leo')]).toEqual(['Live', 'Live'])
      expect(summary(page)).toBe('Hearing Maya and Leo')
      native.emit(about('leo', lost))
      await pass(100)
      expect(status(page, 'Leo')).toBe('No sound arriving')
      expect(alertOf(page, 'Leo')!.text()).toMatch(/^No sound from Leo since .*3:07/)
      expect(status(page, 'Maya')).toBe('Live')
      expect(alertOf(page, 'Maya')).toBeUndefined()
      expect(summary(page)).toBe('No sound from Leo. Hearing Maya')
      // Good news about one is no news about the other.
      native.emit(about('maya'))
      await pass(100)
      expect(alertOf(page, 'Leo')).toBeDefined()
      native.emit(about('leo', { heard: false, microphoneSilent: true }))
      await pass(100)
      expect(status(page, 'Leo')).toBe('Microphone is silent')
      native.emit(about('leo'))
      await pass(100)
      expect(status(page, 'Leo')).toBe('Live')
      expect(alertOf(page, 'Leo')).toBeUndefined()
    })

    describe('a room that sends only sound', () => {
      const says = (id: string, capture: string) => roomOf(id).emit('data', new TextEncoder().encode(JSON.stringify({ capture })), undefined, undefined, 'riselight-capture')

      it.each([['camera', 'Camera failed', "Its camera isn't working"], ['camera-blocked', 'Camera blocked', 'Its camera is blocked']])('says so (%s), is heard, and warns only when its sound stops', async (capture, label, reason) => {
        const page = await openTwo()
        await arrive(page, 'Leo')
        says('maya', capture)
        await pass(1_500)
        const maya = tile(page, 'Maya')
        expect(status(page, 'Maya')).toBe(label)
        expect(maya.get('.room-strip__label').text()).toBe('Mute')
        expect(maya.get('.room-tile__words').text()).toContain(`${reason}, but its microphone is`)
        expect(alertOf(page, 'Maya')).toBeUndefined()
        expect(summary(page)).toBe('Hearing Maya and Leo')
        expect(status(page, 'Leo')).toBe('Live')
        const words = () => maya.get('.room-tile__words').text()
        const silent = { nurseryPresent: false, heard: false }
        // A short gap changes nothing; a longer one does, well before the alarm.
        native.emit(about('maya', silent))
        await pass(4_000)
        expect(words()).toContain('but its microphone is')
        native.emit(about('maya'))
        await pass(3_000)
        expect(words()).toContain('but its microphone is')
        // A call on this phone says nothing about the room.
        native.emit(about('maya', { heard: false }))
        says('maya', capture)
        await pass(8_000)
        expect(words()).toContain('but its microphone is')
        native.emit(about('maya', silent))
        says('maya', capture)
        await pass(6_000)
        expect(alertOf(page, 'Maya')).toBeUndefined()
        expect(words()).toContain(`${reason}, and no sound arrives either`)
        native.emit(about('maya'))
        await pass(100)
        expect(words()).toContain('but its microphone is')
        native.emit(about('maya', lost))
        await pass(100)
        // Moments of sound don't end the alarm, nor what is said about it.
        native.emit(about('maya', { ...lost, nurseryPresent: true, heard: true }))
        await pass(100)
        expect(alertOf(page, 'Maya')!.text()).toContain('No sound from Maya')
        expect(maya.get('.room-tile__words').text()).toContain(`${reason}, and no sound arrives either`)
      })

      it('says so on its own too', async () => {
        const page = await openPage()
        says('maya', 'camera')
        await pass(6_000)
        expect(page.text()).toContain("Its camera isn't working, but its microphone is.")
        expect(page.find('.monitor-audio-notice').exists()).toBe(false)
        native.emit({ ...native.playing, nurseryPresent: false })
        says('maya', 'camera')
        await pass(4_000)
        expect(page.text()).toContain('but its microphone is.')
        await pass(2_000)
        expect(page.text()).toContain('and no sound arrives either.')
        native.emit(native.playing)
        await pass(100)
        expect(page.text()).toContain('but its microphone is.')
        native.emit({ ...native.playing, nurseryPresent: false, alerting: true })
        await pass(100)
        expect(page.text()).toContain("Its camera isn't working, and no sound arrives either.")
        expect(page.get('.monitor-audio-notice').text()).toContain('audio lost')
      })
    })

    it('mutes one room only, and an older report does not undo it', async () => {
      const page = await openBoth()
      await mute(page, 'Maya')
      expect(native.setMuted).toHaveBeenLastCalledWith({ muted: true, nurseryId: 'maya' })
      expect(native.setMuted).not.toHaveBeenCalledWith({ muted: true, nurseryId: 'leo' })
      native.emit(about('maya', { muted: false }))
      await pass(100)
      expect(tile(page, 'Maya').get('.room-strip__label').text()).toBe('Muted')
      // Not heard by choice, but still watched.
      native.emit(about('maya', { muted: true, ...lost }))
      await pass(100)
      expect(alertOf(page, 'Maya')!.text()).toContain('No sound from Maya')
    })

    it('stops only the room that leaves, and goes back to one on its own', async () => {
      const page = await openBoth()
      native.stop.mockClear()
      await press(page, 'Maya')
      expect(native.stop.mock.calls).toEqual([[{ nurseryId: 'maya' }], [{ nurseryId: 'leo' }]])
      const last = starts().at(-1)!
      expect(last).toMatchObject({ nurseryId: 'maya', muted: false })
      expect(last).not.toHaveProperty('alongside')
      expect(native.start.mock.invocationCallOrder.at(-1)).toBeGreaterThan(native.stop.mock.invocationCallOrder.at(-1)!)
    })

    it('shows a removed room as gone and leaves the other playing', async () => {
      const page = await openBoth()
      native.stop.mockClear()
      native.emit(about('leo', { state: 'stopped', nurseryPresent: false, heard: false, nurseryRemoved: true, nurseryName: 'Leo' }))
      await pass(100)
      expect(tile(page, 'Leo').get('[role=alert]').text()).toContain('Leo was removed')
      expect(status(page, 'Maya')).toBe('Live')
      expect(native.stop).not.toHaveBeenCalledWith({ nurseryId: 'maya' })
    })

    describe('leaving the family', () => {
      const leave = async (page: Page) => {
        await press(page, 'More')
        await press(page, 'Leave this family')
        await press(page, 'Leave')
      }
      // As native does: everything ends, and each room says so.
      const endAll = async (options?: { nurseryId: string }) => {
        for (const id of options ? [options.nurseryId] : ['maya', 'leo']) native.emit(about(id, { state: 'stopped', heard: false, nurseryPresent: false }))
      }
      beforeEach(() => { native.stop.mockImplementation(endAll as never) })
      afterEach(() => { native.stop.mockImplementation(async () => undefined); clearCredential.mockReset() })

      it('that fails starts both rooms again, as they were', async () => {
        const page = await openBoth()
        await mute(page, 'Maya')
        let fail = (_: Error): void => undefined
        clearCredential.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject }))
        native.start.mockClear()
        await leave(page)
        // Nothing listens while the phone is still trying.
        for (const name of ['Maya', 'Leo']) expect(alertOf(page, name)!.text()).toBe(`${name}: not listening`)
        expect(starts()).toEqual([])
        fail(new Error('keychain busy'))
        await pass(500)
        expect(page.text()).toContain('Could not leave this family')
        expect(starts()).toEqual([
          expect.objectContaining({ nurseryId: 'maya', alongside: true, muted: true }),
          expect.objectContaining({ nurseryId: 'leo', alongside: true, muted: false })
        ])
        for (const name of ['Maya', 'Leo']) expect(alertOf(page, name)).toBeUndefined()
        expect(summary(page)).toBe('Hearing Leo only')
      })

      it('that works leaves nothing playing', async () => {
        const page = await openBoth()
        clearCredential.mockImplementationOnce(async () => { credential.value = null })
        native.start.mockClear()
        await leave(page)
        await pass(5_000)
        expect(page.find('.room-tile').exists()).toBe(false)
        expect(native.start).not.toHaveBeenCalled()
      })
    })

    it('has native look again at the one room the server says is gone', async () => {
      await openBoth()
      api.token.mockRejectedValue(new MonitorApiError(410, 'gone', 'nursery_removed', 'Leo'))
      roomOf('leo').emit('disconnected', 5)
      await pass(1_500)
      expect(native.recheck.mock.calls).toEqual([[{ nurseryId: 'leo' }]])
    })

    it('ends both once native is refused', async () => {
      const page = await openBoth()
      for (const id of ['maya', 'leo']) native.emit(about(id, { state: 'stopped', accessRemoved: true, heard: false, nurseryPresent: false }))
      await pass(500)
      expect(page.find('.room-tile').exists()).toBe(false)
      expect(page.text()).toContain('This phone was signed out')
      expect(rooms()).toHaveLength(0)
    })

    it('leaves a refused half-minute check to native, which can notify a locked phone', async () => {
      await openBoth()
      native.stop.mockClear()
      api.list.mockRejectedValue(new MonitorApiError(401, 'no'))
      await pass(66_000)
      expect(native.recheck).toHaveBeenCalledWith({ nurseryId: 'maya' })
      expect(native.recheck).toHaveBeenCalledWith({ nurseryId: 'leo' })
      expect(native.stop).not.toHaveBeenCalled()
    })

    it('says so when nothing listens to a room, even one that is muted, and starts it again by itself, muted', async () => {
      const page = await openBoth()
      await mute(page, 'Maya')
      native.emit(about('maya', { state: 'stopped', heard: false, nurseryPresent: false }))
      await pass(100)
      expect(alertOf(page, 'Maya')!.text()).toBe('Maya: not listening. Starting it again…')
      // Leo is still watched: nothing may cover the pictures.
      expect(page.find('[data-testid=tap-to-listen]').exists()).toBe(false)
      native.start.mockClear()
      await pass(1_500)
      expect(starts()).toEqual([expect.objectContaining({ nurseryId: 'maya', alongside: true, muted: true })])
      expect(alertOf(page, 'Maya')).toBeUndefined()
    })

    it.each([['one room', openPage], ['two rooms', openTwo]])('never asks for a tap, however often native stops, and tries less and less often, with %s', async (_, open) => {
      const page = await open()
      native.start.mockRejectedValue(new Error('no'))
      onTestFinished(() => { native.start.mockImplementation(async () => native.playing) })
      native.start.mockClear()
      if (open === openTwo) native.emit(about('maya', { state: 'stopped', heard: false, nurseryPresent: false }))
      else native.emit({ ...native.playing, state: 'stopped', nurseryPresent: false })
      for (let at = 0; at < 300; at++) {
        await pass(1_000)
        expect(page.findAll('button').map(button => button.text()).join('|')).not.toMatch(/tap|start listening/i)
        if (open === openPage) expect(page.find('[data-testid=listening]').exists()).toBe(false)
      }
      expect(starts().length).toBeGreaterThan(8)
      expect(starts().length).toBeLessThan(20)
      native.start.mockImplementation(async ({ nurseryId }) => nurseryId && open === openTwo ? about(nurseryId) : native.playing)
      await pass(31_000)
      expect(page.text()).not.toMatch(/not listening|Trying again/)
    })

    it('says Listening only while native gives a level, not during a call', async () => {
      const page = await openPage()
      native.emit(native.playing)
      await pass(1_000)
      expect(page.find('[data-testid=listening]').exists()).toBe(false)
      native.getLevel.mockImplementation(async () => ({ level: 0.02 }))
      onTestFinished(() => { native.getLevel.mockImplementation(async () => ({ level: null })) })
      await pass(1_000)
      expect(page.get('[data-testid=listening]').text()).toContain('Listening')
      native.getLevel.mockImplementation(async () => ({ level: null }))
      await pass(1_000)
      expect(page.find('[data-testid=listening]').exists()).toBe(false)
    })

    it.each([['one room', openPage], ['two rooms', openTwo]])('offers Try again only while the sound can’t start at all, and then tries at once, with %s', async (_, open) => {
      const both = open === openTwo
      const page = await open()
      const button = () => page.find('[data-testid=try-again]')
      const stop = () => native.emit(both ? about('maya', { state: 'stopped', heard: false, nurseryPresent: false }) : { ...native.playing, state: 'stopped', nurseryPresent: false })
      // It stopped, and starts again by itself.
      stop()
      await pass(500)
      expect(button().exists()).toBe(false)
      await pass(2_000)
      native.start.mockRejectedValue(new Error('no'))
      onTestFinished(() => { native.start.mockImplementation(async () => native.playing) })
      stop()
      await pass(90_000)
      expect(button().text()).toBe('Try again')
      // Not under a finger while it is being tried: it stays until the sound starts.
      for (let at = 0; at < 40; at++) {
        await pass(1_000)
        expect(button().exists()).toBe(true)
      }
      native.start.mockClear()
      await button().trigger('click')
      await pass(100)
      expect(starts()).toHaveLength(1)
      if (both) expect(starts()[0]).toMatchObject({ nurseryId: 'maya' })
      // And soon again, not after the long wait from before.
      await pass(3_500)
      expect(starts().length).toBeGreaterThanOrEqual(3)
      native.start.mockImplementation(async ({ nurseryId }) => nurseryId && both ? about(nurseryId) : native.playing)
      await button().trigger('click')
      await pass(200)
      expect(button().exists()).toBe(false)
      native.start.mockClear()
      await pass(60_000)
      expect(starts()).toEqual([])
    })

    it('names only the rooms that give a level', async () => {
      const page = await openBoth()
      const levels: Record<string, number | null> = { maya: 0.02, leo: 0.02 }
      native.getLevel.mockImplementation((async ({ nurseryId }: { nurseryId: string }) => ({ level: levels[nurseryId] ?? null })) as never)
      onTestFinished(() => { native.getLevel.mockImplementation(async () => ({ level: null })) })
      const line = () => page.find('[data-testid=listening]').exists() ? page.get('[data-testid=listening]').text() : null
      await pass(1_000)
      expect(line()).toBe('Listening to both rooms')
      levels.leo = null
      await pass(1_000)
      expect(line()).toBe('Listening to Maya only')
      levels.maya = null
      await pass(1_000)
      expect(line()).toBeNull()
      levels.leo = 0
      await pass(1_000)
      expect(line()).toBe('Listening to Leo only')
      levels.maya = 0.02
      await pass(1_000)
      expect(line()).toBe('Listening to both rooms')
    })

    it('leaves a room muted that the parent muted, through Both and back, and hears the other', async () => {
      const page = await openBoth()
      await mute(page, 'Maya')
      native.start.mockClear()
      await press(page, 'Maya')
      expect(starts().at(-1)).toMatchObject({ nurseryId: 'maya', muted: true })
      native.emit({ ...native.playing, nurseryId: 'maya', muted: true })
      await pass(100)
      expect(page.get('.room-strip__label').text()).toBe('Muted')
      await press(page, 'Leo')
      expect(starts().at(-1)).toMatchObject({ nurseryId: 'leo', muted: false })
    })

    describe('of a family that streams over the home Wi-Fi', () => {
      const browserAlarm = /alarm can[’']t (sound|ring)|sound the alarm|alarm will then sound|Rings after 2 min, only|an alarm rings|alarm can ring|Sound losses|sound is back|not checked|no sound yet/i
      beforeEach(() => {
        localStorage.setItem('riselight-monitor-direct-v1', JSON.stringify({ deviceId: 'phone', home: maya, away: false }))
        api.token.mockImplementation(async (_credential: unknown, _purpose: string, id = 'maya') =>
          ({ token: id, wsUrl: 'wss://test', nursery: id === 'leo' ? leo : maya, nurseryCount: 2, direct: true }))
        home.open.mockImplementation(() => ({ join: async () => undefined, leave: () => undefined, startAudio: async () => undefined, setPictureWanted: () => undefined, soundBytes: async () => null }))
      })

      it.each([['one room', openPage], ['two rooms', openTwo]])('leaves sound and alarm to native, with %s', async (_, open) => {
        const page = await open()
        await pass(2_000)
        for (const id of ['maya', 'leo']) native.emit(open === openTwo ? about(id, lost) : { ...native.playing, ...lost })
        for (let waited = 0; waited < 90; waited += 5) {
          await pass(5_000)
          expect(page.text()).not.toMatch(browserAlarm)
          expect(page.find('.room-alarm__stop, .room-tile__stop').exists()).toBe(false)
        }
        expect(page.text()).toMatch(open === openTwo ? /No sound from Maya since/ : /audio lost/i)
        for (const id of ['maya', 'leo']) native.emit(open === openTwo ? about(id) : native.playing)
        await pass(5_000)
        expect(page.text()).not.toMatch(browserAlarm)
        // On for the browser alone: the app doesn't try, whatever it kept from a build before it could.
        expect(home.open).not.toHaveBeenCalled()
        expect(home.ring).not.toHaveBeenCalled()
      })

      it.each([['one room', openPage], ['two rooms', openTwo]])('leaves them to native too where it is on for the app, and takes only the picture from there, with %s', async (_, open) => {
        const token = api.token.getMockImplementation()!
        api.token.mockImplementation(async (...asked: unknown[]) => ({ ...await token(...asked), directInApp: true }))
        const page = await open()
        await pass(60_000)
        expect(home.open.mock.calls.map(([options]) => [options.nurseryId, options.pictureOnly])).toEqual(expect.arrayContaining(
          open === openTwo ? [['maya', true], ['leo', true]] : [['maya', true]]))
        for (const id of ['maya', 'leo']) native.emit(open === openTwo ? about(id, lost) : { ...native.playing, ...lost })
        await pass(5_000)
        expect(page.text()).not.toMatch(browserAlarm)
        expect(home.ring).not.toHaveBeenCalled()
        // The next opening needs no token for the picture.
        page.unmount()
        api.token.mockClear()
        await openPage()
        expect(api.token).not.toHaveBeenCalled()
      })

      it('says only that nothing listens to a room, for no number of seconds', async () => {
        const page = await openTwo()
        native.emit(about('maya', { state: 'stopped', heard: false, nurseryPresent: false }))
        await pass(100)
        expect(alertOf(page, 'Maya')!.text()).toBe('Maya: not listening. Starting it again…')
      })

      it.each([['one room', openPage], ['two rooms', openTwo]])('which a browser does itself, with %s', async (_, open) => {
        platform.name = 'web'
        localStorage.setItem('riselight-lost-sound-ring-v1', 'on')
        const page = await open()
        await pass(130_000)
        expect(home.open).toHaveBeenCalled()
        expect(page.text()).toMatch(browserAlarm)
      })
    })

    it('claims no alarm of its own for a build where ringing is a setting, and offers the switch', async () => {
      localStorage.setItem('riselight-lost-sound-ring-v1', 'off')
      const page = await openBoth()
      expect(page.find('[role=switch]').exists()).toBe(false)
      for (const id of ['maya', 'leo']) native.emit(about(id, { lostSoundRing: false }))
      await pass(100)
      expect(page.text()).not.toContain('its own alarm')
      await page.get('[data-testid=ring-line]').trigger('click')
      expect(page.findAll('[role=switch]')).toHaveLength(1)
      expect(page.text()).not.toContain('can’t notify you')
      for (const id of ['maya', 'leo']) native.emit(about(id, { lostSoundRing: false, notificationsAllowed: false, notifications: 'off' }))
      await pass(100)
      expect(page.findAll('[data-testid=alerts-nobody]')).toHaveLength(1)
      expect(page.text()).not.toContain("RiseLight's notifications are off")
    })

    describe('promises for a locked phone only what can come', () => {
      const alerts = 'the sound and its alerts go on'
      const silent = 'nothing would alert you if it is lost'
      const unsure = 'Don’t count on a locked phone now'
      const setting = { lostSoundRing: false, notifications: 'allowed' }
      const note = (page: Page) => page.findAll('.more__note').map(words => words.text()).find(words => /lock/i.test(words) && !words.startsWith('On:'))!
      const cases: [string, object, 'on' | 'off', string][] = [
        ['a ring', { ...setting, lostSoundRing: true, notifications: 'off' }, 'on', alerts],
        ['a notification', setting, 'off', 'you get a notification, which a Focus can hide'],
        ['neither', { ...setting, notifications: 'off' }, 'off', silent],
        ['no answer from iOS', { ...setting, notifications: 'unanswered' }, 'off', silent],
        ['iOS not heard from yet', { ...setting, notifications: undefined }, 'off', silent],
        ['an older build, which always rings', {}, 'off', alerts],
        ['native sound that stopped', { ...setting, lostSoundRing: true, state: 'stopped' }, 'on', unsure],
        ['native sound that is still reconnecting', { ...setting, lostSoundRing: true, state: 'reconnecting' }, 'on', unsure],
        ['a room that is lost', { ...setting, lostSoundRing: true, ...lost }, 'on', unsure]
      ]
      const prepare = (ring: 'on' | 'off') => localStorage.setItem('riselight-lost-sound-ring-v1', ring)
      for (const [what, status, ring, words] of cases) {
        it(`with ${what}, for one room and as the worse of two`, async () => {
          prepare(ring)
          const good = { ...setting, lostSoundRing: ring === 'on' }
          const one = await openPage()
          native.emit({ ...native.playing, ...good, ...(Object.keys(status).length ? status : { lostSoundRing: undefined }) })
          await press(one, 'More')
          expect(note(one)).toContain(words)
          one.unmount()
          const both = await openBoth()
          native.emit(about('maya', words === alerts ? status : good))
          native.emit(about('leo', status))
          await pass(100)
          await press(both, 'More')
          expect(note(both)).toContain(words)
          if (words !== alerts) expect(both.text()).not.toContain(alerts)
        })
      }

      it('but not through a phone call, which native tells only about two rooms', async () => {
        prepare('on')
        const one = await openPage()
        // Exactly as before the call: one room never gets `heard`.
        native.emit({ ...native.playing, ...setting, lostSoundRing: true })
        expect(native.playing).not.toHaveProperty('heard')
        await press(one, 'More')
        expect(note(one)).toContain('but a phone call stops them')
        one.unmount()
        const both = await openBoth()
        native.emit(about('maya', { ...setting, lostSoundRing: true }))
        native.emit(about('leo', { ...setting, lostSoundRing: true, heard: false }))
        await pass(100)
        await press(both, 'More')
        expect(note(both)).toContain(unsure)
      })

      it('and names the call in every other promise too', () => {
        for (const locked of ['rings', 'notifies', 'silent'] as const) {
          for (const words of [LOCKED_WORDS[locked].more, LOCKED_WORDS[locked].sleepy]) expect(words).toContain('a phone call stops')
        }
      })

      it('and takes it back in the dark once native sound stops', async () => {
        prepare('on')
        keepAwake.keepAwake.mockRejectedValueOnce(new Error('no'))
        const page = await openPage()
        native.emit({ ...native.playing, ...setting, lostSoundRing: true })
        await press(page, 'More')
        await press(page, 'Dim the screen for the night')
        await pass(2_500)
        expect(page.get('.dim').text()).toContain('The sound and its alerts go on, but a phone call stops them.')
        native.emit({ ...native.playing, ...setting, lostSoundRing: true, state: 'stopped' })
        await pass(100)
        expect(page.get('.dim').text()).toContain('not everything here is being heard')
        expect(page.get('.dim').text()).not.toContain('go on')
      })
    })

    it('says what Background sound does for both, and when notifications are off', async () => {
      const page = await openBoth()
      expect(page.text()).toContain('Keeps playing, with its alarm, when you leave the app')
      expect(page.text()).not.toContain('only while this page is open')
      await press(page, 'More')
      await press(page, 'Background sound On')
      expect(native.setBackgroundAudio).toHaveBeenLastCalledWith({ enabled: false })
      expect(page.text()).toContain('only while RiseLight is open')
      native.emit(about('leo', { notificationsAllowed: false }))
      await pass(100)
      expect(page.text()).toContain("RiseLight's notifications are off")
      expect(page.text()).not.toContain('Local Network')
      native.emit(about('leo', { localNetworkBlocked: true }))
      await pass(100)
      expect(page.text()).toContain('turn on Local Network in Settings > Apps > RiseLight')
      // The single view's own notices are about a sound that isn't playing.
      expect(page.find('.monitor-audio-notice').exists()).toBe(false)
    })
  })

  // Real viewers: whatever they do between two connections, a tap has to count.
  describe.each([['one room', openPage], ['both rooms', openTwo]] as const)('a connection that drops before the first tap, with %s', (_, open) => {
    const both = open === openTwo
    const begin = async (rooms: (typeof maya)[]) => {
      localStorage.setItem('riselight-lost-sound-ring-v1', 'on')
      const page = await open()
      for (const { displayName } of rooms) await arrive(page, displayName, both ? undefined : page)
      await pass(5_000)
      expect(page.find('[data-testid=tap-to-listen]').exists()).toBe(true)
      return page
    }
    const dropped = (id: string) => {
      const room = roomOf(id)
      const audio = room.tracks.audio
      api.token.mockRejectedValue(new TypeError('no network'))
      room.emit('reconnecting')
      return async () => {
        room.emit('trackUnsubscribed', audio)
        room.emit('disconnected', 5)
        await pass(0)
      }
    }
    const tap = async (page: Page) => {
      BlockedContext.last.resume = async () => { BlockedContext.last.allow() }
      await page.get('[data-testid=tap-to-listen]').trigger('click')
      await pass(100)
    }

    it.each([['while LiveKit still tries', 10, 60], ['between two tries', 10, 5]])('rings 2 minutes after the loss for a tap 10 s into it, %s', async (_, tapAt, endsAt) => {
      const page = await begin(both ? [maya, leo] : [maya])
      const end = dropped('maya')
      let rangAt: number | null = null
      for (let second = 1; second <= 125; second++) {
        await pass(1_000)
        if (second === endsAt) await end()
        if (second === tapAt) {
          await tap(page)
          expect(page.find('[data-testid=tap-to-listen]').exists()).toBe(false)
        }
        if (second > 33) expect(page.text()).toContain('No sound from Maya since')
        if (home.ring.mock.calls.length) rangAt ??= second
      }
      expect(rangAt).toBeGreaterThanOrEqual(117)
      expect(rangAt).toBeLessThanOrEqual(122)
      expect(home.ring).toHaveBeenCalledTimes(1)
    })

    it('goes on asking for the tap, and says the loss next to it', async () => {
      const page = await begin(both ? [maya, leo] : [maya])
      await dropped('maya')()
      await pass(110_000)
      expect(page.get('[data-testid=tap-to-listen]').text()).toContain('the alarm can’t ring')
      await pass(20_000)
      expect(page.get('[data-testid=tap-to-listen]').text()).toContain('until you tap. The alarm will then sound.')
      expect(page.text()).toContain('No sound from Maya since')
      expect(page.get('[data-testid=tap-to-listen]').text()).toContain('Start listening')
      expect(page.get('[data-testid=ring-line]').text()).toContain('No ring until you tap')
      expect(home.ring).not.toHaveBeenCalled()
    })
  })

  describe('the single view\'s picture', () => {
    const header = (page: Page) => page.get('.room-strip').text()
    const hide = (hidden: boolean) => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: hidden ? 'hidden' : 'visible' })
      document.dispatchEvent(new Event('visibilitychange'))
    }
    afterEach(() => { Reflect.deleteProperty(document, 'visibilityState') })

    it('says when it is frozen', async () => {
      const page = await openPage()
      const { video } = await arrive(page, 'Maya', page)
      BlockedContext.last.allow()
      await pass(2_000)
      expect(header(page)).toContain('Live')
      video.moving = false
      await pass(7_000)
      expect(header(page)).toContain('Picture frozen')
      video.moving = true
      await page.get('.room-picture__retry').trigger('click')
      await pass(3_500)
      expect(header(page)).toContain('Live')
    })

    it('is not frozen because the page is hidden, and plays again on return', async () => {
      const page = await openPage()
      const { video, element } = await arrive(page, 'Maya', page)
      BlockedContext.last.allow()
      await pass(2_000)
      hide(true)
      video.moving = false
      video.paused = true
      await pass(60_000)
      expect(header(page)).not.toContain('frozen')
      expect(element.play).not.toHaveBeenCalled()
      video.moving = true
      hide(false)
      expect(element.play).toHaveBeenCalled()
      await pass(1_000)
      expect(header(page)).toContain('Live')
    })

    it('says it can\'t be checked where frames aren\'t counted', async () => {
      const page = await openPage()
      await arrive(page, 'Maya', page, { getVideoPlaybackQuality: undefined, videoWidth: 640, readyState: 4 })
      for (let second = 0; second < 30; second++) {
        await pass(1_000)
        expect(header(page)).not.toMatch(/Live|frozen|No picture/)
      }
      expect(header(page)).toContain('picture not checked')
      expect(page.find('.room-strip__dot--good').exists()).toBe(false)
    })

    it('counts frames by callback where the total stays at zero', async () => {
      const page = await openPage()
      let callback: (() => void) | null = null
      await arrive(page, 'Maya', page, {
        getVideoPlaybackQuality: () => ({ totalVideoFrames: 0 }) as VideoPlaybackQuality,
        requestVideoFrameCallback: next => { callback = next as never; return 1 },
        cancelVideoFrameCallback: () => undefined
      })
      BlockedContext.last.allow()
      for (let i = 0; i < 20; i++) { callback!(); await pass(500) }
      expect(header(page)).toContain('Live')
      await pass(7_000)
      expect(header(page)).toContain('Picture frozen')
    })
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
      expect(page.text()).toContain('This screen may turn off')
      await press(page, 'See both rooms')
      expect(page.get('.watch-notices').text()).toContain('This screen may turn off')
      wakeLock.request.mockImplementation(async () => Object.assign(new EventTarget(), { release: async () => undefined }))
      await page.get('.room-picture__tap').trigger('click')
      await pass(100)
      expect(page.text()).not.toContain('turn its screen off')
    })

    it('is left to the iPhone app\'s own habit, and nothing is claimed about it', async () => {
      platform.name = 'ios'
      const page = await openPage()
      await pass(5_000)
      expect(wakeLock.request).not.toHaveBeenCalled()
      expect(keepAwake.keepAwake).not.toHaveBeenCalled()
      expect(keepAwake.allowSleep).not.toHaveBeenCalled()
      expect(page.text()).not.toContain('turn its screen off')
    })

    it('is kept on in the iPhone app while it is dimmed, and never said to be where that failed', async () => {
      platform.name = 'ios'
      const page = await openPage()
      const dim = async () => {
        await page.get('button[aria-label="More"]').trigger('click')
        await page.findAll('button').find(button => button.text().startsWith('Dim the screen'))!.trigger('click')
        await pass(2_500)
      }
      await page.get('button[aria-label="More"]').trigger('click')
      expect(page.text()).toContain('You can also lock the phone: the sound and its alerts go on, but a phone call stops them.')
      await dim()
      expect(keepAwake.keepAwake).toHaveBeenCalledTimes(1)
      expect(page.get('.dim').text()).toContain('The screen is kept on.')
      expect(page.get('.dim').text()).not.toContain('Don’t lock')
      await page.get('.dim').trigger('click')
      await pass(500)
      expect(keepAwake.allowSleep).toHaveBeenCalledTimes(1)
      keepAwake.keepAwake.mockRejectedValueOnce(new Error('no'))
      await dim()
      const words = page.findAll('.dim').at(-1)!.text()
      expect(words).toContain('This screen may turn off. The sound and its alerts go on, but a phone call stops them.')
      expect(words).not.toContain('kept on')
    })

    it('is kept on natively in the Android app, also across to and from the night light', async () => {
      platform.name = 'android'
      wakeLock.request.mockRejectedValue(new Error('no'))
      const light = () => mount(defineComponent({ setup() { useKeepAwake(computed(() => true)); return () => null } }))
      const before = light()
      const page = await openPage()
      // The new page starts before the old one ends.
      before.unmount()
      await pass(5_000)
      expect(keepAwake.keepAwake).toHaveBeenCalledTimes(2)
      expect(keepAwake.allowSleep).not.toHaveBeenCalled()
      expect(page.text()).not.toContain('turn its screen off')
      const after = light()
      page.unmount()
      await flushPromises()
      expect(keepAwake.allowSleep).not.toHaveBeenCalled()
      after.unmount()
      await flushPromises()
      expect(keepAwake.allowSleep).toHaveBeenCalledTimes(1)
    })
  })

  // An iPad that nobody watches may be out of LiveKit on purpose, and comes when it is called.
  describe('a room whose iPad is asleep', () => {
    beforeEach(() => {
      localStorage.setItem('riselight-lost-sound-ring-v1', 'on')
      api.list.mockImplementation(async () => ({
        familyName: '', homeNurseryId: 'maya', canManage: true,
        nurseries: [{ ...maya, online: true, capture: 'ready' }, { ...leo, online: true, asleep: true, capture: 'ready' }]
      }))
    })
    /** Only the picture's half of `arrive`: the camera opens before the microphone. */
    const pictureOnly = (id: string) => roomOf(id).emit('trackSubscribed', { kind: 'video', mediaStreamTrack: {}, attach: vi.fn(), detach: vi.fn() }, { kind: 'video' })

    it('sets off no alarm and no "No sound" when it is opened from one whose alarm is on, and is Live only once heard', async () => {
      const page = await openPage()
      await arrive(page, 'Maya', page)
      BlockedContext.last.allow()
      await pass(3_000)
      expect(page.text()).toContain('Live')
      expect(page.text()).toContain('Rings after 2 min, only')
      await page.findAll('.nursery-switcher__room').find(room => room.text().startsWith('Leo'))!.trigger('click')
      for (let second = 0; second < 120; second += 5) {
        await pass(5_000)
        expect(page.text()).not.toMatch(/No sound|Nothing heard/)
        expect(page.text()).toContain('No ring for Leo until its sound comes')
      }
      expect(page.text()).toContain("Leo isn't answering")
      expect(home.ring).not.toHaveBeenCalled()
      pictureOnly('leo')
      await pass(2_000)
      expect(page.text()).not.toContain('Live')
      await arrive(page, 'Leo', page)
      await pass(3_000)
      expect(page.text()).toContain('LeoLive')
      expect(page.text()).toContain('Rings after 2 min, only')
      expect(home.ring).not.toHaveBeenCalled()
    })

    it('does the same as one of two, and leaves the other room alone', async () => {
      const page = await openTwo()
      await arrive(page, 'Maya')
      BlockedContext.last.allow()
      await pass(20_000)
      expect(status(page, 'Leo')).toBe('Waiting for the iPad')
      expect(alertOf(page, 'Leo')).toBeUndefined()
      await pass(100_000)
      expect(tile(page, 'Leo').text()).not.toMatch(/no sound since/i)
      expect(tile(page, 'Leo').text()).toContain("Leo isn't answering")
      expect(status(page, 'Maya')).toBe('Live')
      expect(home.ring).not.toHaveBeenCalled()
      pictureOnly('leo')
      await pass(2_000)
      expect(status(page, 'Leo')).not.toBe('Live')
      await arrive(page, 'Leo')
      await pass(3_000)
      expect(status(page, 'Leo')).toBe('Live')
      expect(alertOf(page, 'Leo')).toBeUndefined()
      expect(home.ring).not.toHaveBeenCalled()
    })
  })

  describe('a request for a token that nobody answers', () => {
    const SECOND = 1_000
    interface Ask { room: string; at: number; ended: number | null }
    let asks: Ask[] = []
    /** When the nth request for a room is answered: seconds from then, 'never', or a refusal at once. */
    let answers: (room: string, n: number) => number | 'never' | 'refused' | 'failing' = () => 0
    const answer = (body: object, status = 200) => ({ ok: status < 400, status, json: async () => body })
    const online: EventListenerOrEventListenerObject[] = []
    // A request still waiting when its test ends would ask again in the next one.
    afterEach(() => { for (const listener of online.splice(0)) window.removeEventListener('online', listener) })
    beforeEach(async () => {
      const add = window.addEventListener.bind(window)
      const spy = vi.spyOn(window, 'addEventListener').mockImplementation((type: string, listener: EventListenerOrEventListenerObject) => {
        if (type === 'online') online.push(listener)
        add(type, listener)
      })
      onTestFinished(() => { spy.mockRestore() })
      asks = []
      const { forgetPatienceForTests, getMediaToken } = await vi.importActual<typeof import('../utils/monitorApi')>('../utils/monitorApi')
      forgetPatienceForTests()
      api.token.mockImplementation(getMediaToken)
      // Ending a request doesn't keep its answer from coming here, which is the worst case.
      vi.stubGlobal('fetch', async (_path: string, options: RequestInit) => {
        const { nurseryId = 'maya' } = JSON.parse(options.body as string) as { nurseryId?: string }
        const ask: Ask = { room: nurseryId, at: performance.now(), ended: null }
        asks.push(ask)
        options.signal?.addEventListener('abort', () => { ask.ended = performance.now() })
        const n = of(nurseryId).length
        const when = answers(nurseryId, n)
        if (when === 'never') return new Promise(() => undefined)
        if (when === 'failing') return answer({ error: 'down' }, 503)
        if (when === 'refused') return answer({ error: 'no' }, 401)
        if (when) await new Promise(resolve => setTimeout(resolve, when * SECOND))
        return answer({ token: nurseryId, wsUrl: 'wss://test', nursery: nurseryId === 'leo' ? leo : maya, nurseryCount: 2 })
      })
    })
    const of = (room: string) => asks.filter(ask => ask.room === room)
    const says = (page: Page, name: string, both: boolean) => both ? status(page, name) : page.get('.room-strip__status').text()
    /** Two rooms are chosen, so the page opens with them. */
    const start = async (both: boolean) => {
      if (both) {
        const usual = answers
        answers = () => 0
        const before = await openTwo()
        before.unmount()
        asks = []
        liveKit.FakeRoom.all = []
        answers = usual
      }
      const page = mount(MonitorPage, { global: { stubs: { NuxtLink: true } } })
      await pass(100)
      return page
    }
    const views: [string, boolean][] = [['one room', false], ['two rooms', true]]

    it.each(views)('is given up after 15 seconds and asked again, with %s', async (_, both) => {
      const wanted = both ? ['maya', 'leo'] : ['maya']
      answers = (_room, n) => n === 1 ? 'never' : 0
      const page = await start(both)
      await pass(14 * SECOND)
      for (const room of wanted) expect(of(room)).toHaveLength(1)
      expect(says(page, 'Maya', both)).toBe('Connecting')
      expect(rooms()).toHaveLength(0)
      await pass(1 * SECOND)
      expect(says(page, 'Maya', both)).toBe('Reconnecting')
      await pass(1_500)
      for (const room of wanted) expect(of(room)).toHaveLength(2)
      expect(rooms().map(room => room.token).sort()).toEqual([...wanted].sort())
    })

    it.each(views)('changes nothing when its answer comes after 36 seconds, with %s', async (_, both) => {
      const wanted = both ? ['maya', 'leo'] : ['maya']
      answers = (_room, n) => n === 1 ? 36 : 0
      const page = await start(both)
      await pass(17 * SECOND)
      const opened = [...liveKit.FakeRoom.all]
      expect(opened.map(room => room.token).sort()).toEqual([...wanted].sort())
      await pass(60 * SECOND)
      // The same rooms, never left, and no other ever made.
      expect(liveKit.FakeRoom.all).toEqual(opened)
      expect(rooms()).toHaveLength(wanted.length)
      for (const room of wanted) expect(of(room)).toHaveLength(2)
      expect(says(page, 'Maya', both)).not.toMatch(/connecting/i)
    })

    it.each([17, 25, 40].flatMap(seconds => views.map(([view, both]) => ({ seconds, view, both }))))(
      'gets in although every answer takes $seconds seconds, with $view, and starts from 15 again after that', async ({ seconds, both }) => {
        const wanted = both ? ['maya', 'leo'] : ['maya']
        const tries = seconds > 30 ? 3 : 2
        answers = () => seconds
        const page = await start(both)
        await pass((tries === 3 ? 15 + 1 + 30 + 2 + seconds : 15 + 1 + seconds) * SECOND + 500)
        expect(rooms().map(room => room.token).sort()).toEqual([...wanted].sort())
        for (const room of wanted) expect(of(room)).toHaveLength(tries)
        expect(says(page, 'Maya', both)).not.toMatch(/connecting/i)
        await pass(120 * SECOND)
        expect(liveKit.FakeRoom.all).toHaveLength(wanted.length)
        answers = () => 'never'
        roomOf('maya').emit('disconnected', 5)
        await pass(20 * SECOND)
        const next = of('maya')[tries]!
        expect(Math.round((next.ended! - next.at) / SECOND)).toBe(15)
      })

    it.each(views.flatMap(([view, both]) => [{ view, both, how: 'unanswered' }, { view, both, how: 'failing' }]))(
      'adds one line to the list of lost sounds for the opened page, however long requests stay $how, with $view', async ({ both, how }) => {
        noteSoundLoss({ room: 'maya', kind: 'lost', from: Date.now() - 60_000, until: Date.now() - 50_000 })
        answers = () => how === 'failing' ? 'failing' : 'never'
        const before = soundLosses('maya').length
        const page = await start(both)
        await pass(3_600 * SECOND)
        const opened = soundLosses('maya').filter(({ kind }) => kind === 'opened')
        // Two rooms: once more for the page that chose them, in each way it showed the room.
        expect(opened).toHaveLength(both ? 3 : 1)
        expect(soundLosses('maya').filter(({ kind }) => kind === 'lost')).toHaveLength(before)
        page.unmount()
        await start(false)
        expect(soundLosses('maya').filter(({ kind }) => kind === 'opened')).toHaveLength(opened.length + 1)
      })

    it.each(views)('says in the list how long an opened room was not heard, in one line, with %s', async (_, both) => {
      answers = (_room, n) => n % 3 ? 'never' : 'failing'
      const page = await start(both)
      const since = Date.now()
      const unheard = () => soundLosses('maya').filter(({ kind }) => kind === 'unheard')
      await pass(12 * SECOND)
      expect(unheard()).toEqual([{ room: 'maya', kind: 'unheard', from: expect.any(Number), until: null }])
      const { from } = unheard()[0]!
      expect(Math.abs(from - since)).toBeLessThan(SECOND)
      await pass(2 * 3_600 * SECOND)
      expect(unheard()).toHaveLength(1)
      answers = () => 0
      await pass(91 * SECOND)
      if (both) await arrive(page, 'Leo')
      await arrive(page, 'Maya', both ? undefined : page)
      BlockedContext.last.allow()
      await pass(5 * SECOND)
      expect(unheard()).toHaveLength(1)
      expect((unheard()[0]!.until! - from) / 3_600 / SECOND).toBeGreaterThan(2)
      await page.get('[data-testid="ring-line"]').trigger('click')
      expect(page.text() + document.body.textContent).toMatch(/ to .*: nothing heard since the page was opened/)
      // Heard once, what is missing later is a loss.
      const { until } = unheard()[0]!
      roomOf('maya').emit('disconnected', 5)
      answers = () => 'never'
      await pass(60 * SECOND)
      expect(unheard()).toEqual([expect.objectContaining({ until })])
      expect(soundLosses('maya').at(-1)).toMatchObject({ kind: 'lost', until: null })
    })

    it('files a loss under its room when only the first answer says which room that is', async () => {
      api.list.mockRejectedValue(new Error('no network'))
      answers = (_room, n) => n === 1 ? 'never' : 0
      const page = await start(false)
      expect(page.findComponent({ name: 'RoomAlarm' }).props('viewer').nurseryId.value).toBeNull()
      await pass(17 * SECOND)
      await arrive(page, 'Maya', page)
      BlockedContext.last.allow()
      await pass(5 * SECOND)
      answers = () => 'never'
      roomOf('maya').emit('disconnected', 5)
      await pass(60 * SECOND)
      expect(soundLosses('')).toEqual([])
      expect(soundLosses('maya').filter(({ kind }) => kind === 'opened')).toHaveLength(1)
      expect(soundLosses('maya').at(-1)).toMatchObject({ kind: 'lost', until: null })
    })

    it.each(views)('adds no such line for a room heard soon, and ends it when the page is closed, with %s', async (_, both) => {
      const kinds = () => soundLosses('maya').filter(({ kind }) => kind === 'unheard')
      answers = () => 0
      const page = await start(both)
      if (both) await arrive(page, 'Leo')
      await arrive(page, 'Maya', both ? undefined : page)
      await pass(60 * SECOND)
      expect(kinds()).toEqual([])
      page.unmount()
      answers = () => 'never'
      const next = await start(false)
      await pass(60 * SECOND)
      expect(kinds()).toMatchObject([{ until: null }])
      next.unmount()
      const { from, until } = kinds()[0]!
      expect(Math.round((until! - from) / SECOND)).toBe(60)
    })

    it.each(views)('is asked again at once when the network returns, with %s', async (_, both) => {
      const wanted = both ? ['maya', 'leo'] : ['maya']
      answers = () => 'never'
      const page = await start(both)
      // Until it may take 60 seconds.
      await pass(60 * SECOND)
      for (const room of wanted) expect(of(room)).toHaveLength(3)
      answers = () => 0
      window.dispatchEvent(new Event('online'))
      await pass(100)
      for (const room of wanted) {
        expect(of(room)).toHaveLength(4)
        expect(of(room)[2]!.ended).not.toBeNull()
      }
      expect(rooms().map(room => room.token).sort()).toEqual([...wanted].sort())
      expect(says(page, 'Maya', both)).not.toMatch(/connecting/i)
    })

    it.each(views)('makes no storm of a network that comes and goes, with %s', async (_, both) => {
      const wanted = both ? ['maya', 'leo'] : ['maya']
      answers = () => 'never'
      await start(both)
      for (let second = 0; second < 3_600; second += 2) {
        window.dispatchEvent(new Event('online'))
        await pass(2 * SECOND)
      }
      for (const room of wanted) {
        expect(of(room).length).toBeLessThanOrEqual(46)
        expect(of(room).filter(ask => ask.ended === null).length).toBeLessThanOrEqual(1)
      }
    })

    it.each([2, 5, 10, 14].flatMap(every => views.map(([view, both]) => ({ every, view, both }))))(
      'gets in with answers after 17 seconds although the network returns every $every seconds, with $view', async ({ every, both }) => {
        answers = () => 17
        await start(both)
        for (let second = 0; second < 60; second += every) {
          await pass(every * SECOND)
          window.dispatchEvent(new Event('online'))
        }
        expect(rooms().map(room => room.token).sort()).toEqual(both ? ['leo', 'maya'] : ['maya'])
        for (const room of rooms()) expect(of(room.token as string)).toHaveLength(3)
      })

    it('gets 15 seconds again after an error', async () => {
      answers = (_room, n) => n === 3 ? 'failing' : 'never'
      await start(false)
      await pass(90 * SECOND)
      expect(of('maya').map(ask => ask.ended && Math.round((ask.ended - ask.at) / SECOND)).slice(0, 4)).toEqual([15, 30, 0, 15])
    })

    it('leaves the other room alone', async () => {
      answers = room => room === 'leo' ? 'never' : 0
      const page = await start(true)
      await arrive(page, 'Maya')
      BlockedContext.last.allow()
      const room = roomOf('maya')
      for (let waited = 0; waited < 180; waited += 5) {
        await pass(5 * SECOND)
        expect(status(page, 'Maya')).toBe('Live')
        expect(status(page, 'Leo')).toMatch(/^(Connecting|Reconnecting)$/)
      }
      expect(rooms()).toEqual([room])
      expect(of('maya')).toHaveLength(1)
    })

    it.each(views)('is asked again one at a time, with waits of up to 30 seconds, for as long as it takes, with %s', async (_, both) => {
      const wanted = both ? ['maya', 'leo'] : ['maya']
      answers = () => 'never'
      const page = await start(both)
      await pass(3_600 * SECOND)
      for (const room of wanted) {
        const mine = of(room)
        const gaps = mine.slice(1).map((ask, index) => Math.round((ask.at - mine[index]!.ended!) / SECOND))
        // Never two at once, and the usual waits between them.
        expect(gaps.slice(0, 7)).toEqual([1, 2, 4, 8, 16, 30, 30])
        expect(mine.slice(0, 5).map(ask => Math.round((ask.ended! - ask.at) / SECOND))).toEqual([15, 30, 60, 60, 60])
        expect(mine.length).toBeLessThanOrEqual(45)
        expect(mine.length).toBeGreaterThanOrEqual(40)
      }
      expect(liveKit.FakeRoom.all).toHaveLength(0)
      answers = () => 0
      await pass(91 * SECOND)
      expect(rooms().map(room => room.token).sort()).toEqual([...wanted].sort())
      expect(says(page, 'Maya', both)).not.toMatch(/connecting/i)
    })

    it.each(views)('is not asked again after a clear refusal, with %s', async (_, both) => {
      answers = (_room, n) => n === 1 ? 'never' : 'refused'
      const page = await start(both)
      await pass(30 * SECOND)
      expect(page.text()).toContain('Signed out')
      const asked = asks.length
      await pass(3_600 * SECOND)
      expect(asks).toHaveLength(asked)
      expect(liveKit.FakeRoom.all).toHaveLength(0)
    })

    it.each(views)('tells a lost sound, and rings, from the moment it was lost, with %s', async (_, both) => {
      localStorage.setItem('riselight-lost-sound-ring-v1', 'on')
      // Lost in the second half of a minute, so a time counted from the warning 30 s later is another one,
      // but not at its very turn: the page may count from the second before.
      vi.setSystemTime(new Date(2026, 0, 1, 12, 0, 35))
      answers = () => 0
      const page = await start(both)
      if (both) await arrive(page, 'Leo')
      await arrive(page, 'Maya', both ? undefined : page)
      BlockedContext.last.allow()
      await pass(5 * SECOND)
      const since = new Date()
      answers = room => room === 'maya' ? 'never' : 0
      roomOf('maya').emit('disconnected', 5)
      home.ring.mockClear()
      await pass(100)
      expect(page.text()).toContain('No sound from Maya')
      await pass(32 * SECOND)
      expect(page.text()).toContain(`No sound from Maya since ${formatClockTime(since)}`)
      await pass(83 * SECOND)
      expect(home.ring).not.toHaveBeenCalled()
      expect(of('maya').length).toBeGreaterThan(3)
      await pass(8 * SECOND)
      expect(home.ring).toHaveBeenCalledTimes(1)
      expect(page.text()).toContain(`No sound from Maya since ${formatClockTime(since)}`)
    })
  })

  describe('of a family that watches over the home Wi-Fi alone', () => {
    type Opened = { options: { nurseryId: string; homeOnlyAt?: number; playedBefore?: boolean; nurseryOff: () => boolean; liveKitNow: boolean; liveKit: (events: object) => Promise<unknown> }; events: Record<string, (...given: unknown[]) => void>; left: boolean }
    let opened: Opened[] = []
    const last = (id = 'maya') => opened.filter(({ options }) => options.nurseryId === id).at(-1)!
    beforeEach(() => {
      opened = []
      localStorage.setItem('riselight-lost-sound-ring-v1', 'on')
      api.token.mockImplementation(async (_credential: unknown, purpose: string, id = 'maya') =>
        ({ homeOnly: true, role: 'owner', purpose, nursery: id === 'leo' ? leo : maya, nurseryCount: 2, direct: true, directInApp: true }))
      api.list.mockImplementation(async () => ({ familyName: '', homeNurseryId: 'maya', canManage: true, homeOnly: true, nurseries: [{ ...maya, online: true }, { ...leo, online: true }] }))
      home.open.mockImplementation((options: Opened['options'], events: Opened['events']) => {
        const room: Opened = { options, events, left: false }
        opened.push(room)
        return { join: () => new Promise(() => undefined), leave: () => { room.left = true }, startAudio: async () => undefined, setPictureWanted: () => undefined, soundBytes: async () => null }
      })
    })
    const WORDS = /Can’t reach the iPad in Maya.*Watching works when this phone is on the same Wi-Fi\. A guest network doesn’t count\./

    it.each([['one room', openPage], ['two rooms', openTwo]])('says where watching works to a phone that is away, without ringing or trying on, with %s', async (_, open) => {
      const page = await open()
      expect(last().options).toMatchObject({ liveKitNow: false, playedBefore: false, homeOnlyAt: expect.any(Number) })
      await pass(15_000)
      for (const room of opened.filter(({ left }) => !left)) room.events.outOfReach('away')
      await pass(100)
      expect(page.text()).toMatch(WORDS)
      expect(page.text()).toContain('Not monitoring')
      expect(page.text()).not.toMatch(/Live\b|Reconnecting|Talk/)
      const tries = opened.length
      for (let waited = 0; waited < 200; waited += 5) {
        await pass(5_000)
        expect(page.text()).not.toMatch(/(No sound|Nothing heard) from \w+ since|Start listening/)
      }
      expect(home.ring).not.toHaveBeenCalled()
      expect(opened).toHaveLength(tries)
      expect(liveKit.FakeRoom.all).toHaveLength(0)
      await page.findAll('button').find(button => button.text() === 'Try again')!.trigger('click')
      await pass(100)
      expect(opened).toHaveLength(tries + 1)
      expect(last().options.homeOnlyAt).toBe(-Infinity)
      expect(page.text()).not.toMatch(WORDS)
    })

    it('says that two phones are watching already', async () => {
      const page = await openPage()
      last().events.outOfReach('full')
      await pass(100)
      expect(page.text()).toContain('Two phones are already watching Maya')
    })

    it('looks again by itself when the phone is on another network', async () => {
      await openPage()
      last().events.outOfReach('away')
      await pass(100)
      const tries = opened.length
      window.dispatchEvent(new Event('online'))
      await pass(100)
      expect(opened).toHaveLength(tries + 1)
    })

    it.each([['one room', openPage], ['two rooms', openTwo]])('rings for a room that was lost as for any other, and says what to check, with %s', async (_, open) => {
      const page = await open()
      const context = BlockedContext.last
      const { events } = last()
      const audio = { kind: 'audio', mediaStreamTrack: {}, attach: vi.fn(), detach: vi.fn() }
      events.track(audio)
      events.reconnected()
      context?.allow()
      await pass(3_000)
      events.trackGone(audio)
      events.reconnecting()
      await pass(40_000)
      expect(page.text()).toMatch(/(No sound|Nothing heard) from Maya since/)
      expect(page.text()).not.toMatch(/Can’t reach the iPad/)
      if (open === openPage) expect(page.text()).toContain('This phone has to be on the iPad’s Wi-Fi.')
      await pass(130_000)
      expect(home.ring).toHaveBeenCalled()
      // Nor can a later connection call it anything else.
      events.lost()
      await pass(2_000)
      expect(last().options.playedBefore).toBe(true)
    })

    it('asks for LiveKit in vain, and never joins it', async () => {
      await openPage()
      await expect(last().options.liveKit({})).rejects.toThrow('This family watches on the home Wi-Fi')
      expect(liveKit.FakeRoom.all).toHaveLength(0)
    })

    it('says so where the browser can’t, and doesn’t try on', async () => {
      home.open.mockImplementation(() => null)
      const page = await openPage()
      expect(page.text()).toContain('This browser can’t watch on the home Wi-Fi.')
      const asked = api.token.mock.calls.length
      await pass(5 * 60_000)
      expect(api.token).toHaveBeenCalledTimes(asked)
      expect(home.ring).not.toHaveBeenCalled()
    })

    it('says in the iPhone app what native found, and starts it again with "Try again"', async () => {
      platform.name = 'ios'
      const page = await openPage()
      // The picture never decides it: that would open it anew every few seconds.
      expect(last().options.playedBefore).toBe(true)
      native.emit({ ...native.playing, state: 'stopped', nurseryPresent: false, outOfReach: 'notAllowed', nurseryId: 'maya' })
      await pass(100)
      expect(page.text()).toContain('Turn on Local Network in Settings > Apps > RiseLight')
      native.emit({ ...native.playing, state: 'stopped', nurseryPresent: false, outOfReach: 'notAllowed', nurseryId: 'maya' })
      const starts = native.start.mock.calls.length
      await pass(5 * 60_000)
      expect(native.start).toHaveBeenCalledTimes(starts)
      await press(page, 'Try again')
      expect(native.start).toHaveBeenCalledTimes(starts + 1)
    })

    it.each([['one room', openPage, 'Try again'], ['two rooms', openTwo, 'Try Maya again']])('in the iPhone app starts again at the first "Try again", though the app repeats its last word meanwhile, with %s', async (_, open, button) => {
      platform.name = 'ios'
      const alongside = open === openTwo
      const about = (more: object) => ({ ...native.playing, lostSoundRing: true, nurseryId: 'maya', ...(alongside && { alongside, heard: true }), ...more })
      native.start.mockImplementation(async options => ({ ...about({}), nurseryId: options.nurseryId ?? 'maya' }))
      let said: object | null = null
      // What NurseryAudioController.swift does: every setting is answered with how things are, and until the start that is how they were.
      const settings = native as unknown as { setLostSoundRing?: () => Promise<void> }
      settings.setLostSoundRing = async () => { if (said) native.emit(said) }
      onTestFinished(() => { delete settings.setLostSoundRing; native.start.mockImplementation(async () => native.playing) })
      const page = await open()
      native.emit(said = about({ state: 'stopped', nurseryPresent: false, heard: false, outOfReach: 'away' }))
      await pass(100)
      expect(page.text()).toMatch(WORDS)
      const starts = native.start.mock.calls.length
      await press(page, button)
      expect(native.start).toHaveBeenCalledTimes(starts + 1)
      expect(page.text()).not.toMatch(WORDS)
      await pass(10_000)
      expect(page.text()).not.toContain('Not monitoring')
      // And its next word counts.
      native.emit(said)
      await pass(100)
      expect(page.text()).toMatch(WORDS)
    })

    it('tells our server that it knew no LiveKit, so that the iPad is called back once the rule is lifted', async () => {
      const page = await openPage()
      await expect(last().options.liveKit({})).rejects.toThrow()
      expect(api.token.mock.calls.at(-1)!.slice(3)).toEqual([undefined, true])
      page.unmount()
    })

    it('says that the iPad is off, and since when, instead of blaming the Wi-Fi', async () => {
      // The family's only room: the list isn't asked for while it plays.
      api.list.mockImplementation(async () => ({ familyName: '', homeNurseryId: 'maya', canManage: true, homeOnly: true, nurseries: [{ ...maya, online: true }] }))
      const page = await openPage()
      const { events, options } = last()
      const audio = { kind: 'audio', mediaStreamTrack: {}, attach: vi.fn(), detach: vi.fn() }
      events.track(audio)
      events.reconnected()
      await pass(3_000)
      events.trackGone(audio)
      events.reconnecting()
      await pass(20_000)
      expect(options.nurseryOff()).toBe(false)
      // The iPad lost its power: the service says nothing, and the list a minute later.
      api.list.mockImplementation(async () => ({ familyName: '', homeNurseryId: 'maya', canManage: true, homeOnly: true, nurseries: [{ ...maya, online: false, lastSeenAt: new Date(Date.now() - 60_000).toISOString() }] }))
      await pass(65_000)
      expect(options.nurseryOff()).toBe(true)
      events.reconnected()
      await pass(1_000)
      expect(page.text()).toMatch(/Maya is off.*Last seen/)
      expect(page.text()).toMatch(/(No sound|Nothing heard) from Maya since/)
      expect(page.text()).not.toContain('This phone has to be on the iPad’s Wi-Fi.')
      const asked = api.list.mock.calls.length
      events.nursery(false)
      await pass(1_000)
      expect(api.list).toHaveBeenCalledTimes(asked)
      events.nursery(true)
      await pass(10_000)
      expect(api.list.mock.calls.length).toBeGreaterThan(asked)
    })
  })
})
