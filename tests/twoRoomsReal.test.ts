// @vitest-environment happy-dom
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { computed, defineComponent, ref } from 'vue'

// The monitor page with its real viewers, one per room; only LiveKit, the
// server and Web Audio are made up.

const platform = vi.hoisted(() => ({ name: 'web' }))
/** The iPhone app's native sound. */
const native = vi.hoisted(() => {
  let listener: ((status: unknown) => void) | null = null
  const playing = { state: 'connected', muted: false, nurseryPresent: true, alerting: false, accessRemoved: false }
  const done = () => vi.fn(async () => undefined)
  return {
    playing,
    start: vi.fn(async () => playing), stop: done(), recheck: done(), setMuted: done(), setNurseryName: done(),
    setBackgroundAudio: done(), setBoost: done(), setAudioMode: done(),
    addListener: vi.fn(async (_event: string, heard: (status: unknown) => void) => { listener = heard; return { remove: done() } }),
    emit: (status: unknown) => listener?.(status)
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

import MonitorPage from '../pages/monitor.vue'
import { forgetRefusedDevicesForTests } from '../composables/useMonitorViewer'
import { NURSERY_CHOICE_STORAGE_KEY, useNurseries } from '../composables/useNurseries'
import { useKeepAwake } from '../composables/useKeepAwake'
import { MonitorApiError } from '../utils/monitorApi'
import { CAPTURE_TOPIC, encodeCapture, type CaptureReport } from '../utils/nurseryStatus'

enableAutoUnmount(afterEach)

const wakeLock = { request: vi.fn() }

describe('two rooms with real viewers', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.clearAllMocks()
    platform.name = 'web'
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
    // Opening asks for the list more than once; the gate spreads that over 5 seconds.
    await pass(5_100)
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
    await pass(5_000)
    return page
  }
  const tile = (page: Page, name: string) => page.get(`section[aria-label="${name}"]`)
  const status = (page: Page, name: string) => tile(page, name).get('.room-tile__status').text()

  /** The room's picture and sound arrive, in its tile or the single view. `video.frames` is what the element has shown. */
  const arrive = async (page: Page, name: string, place: { get: Page['get'] } = tile(page, name), browser: Partial<HTMLVideoElement> = {}) => {
    const element = place.get('video').element as HTMLVideoElement
    const video = { frames: 0, moving: true, paused: false, kind: 'video', mediaStreamTrack: {}, attach: vi.fn(), detach: vi.fn() }
    Object.defineProperty(element, 'paused', { get: () => video.paused })
    element.getVideoPlaybackQuality = () => ({ totalVideoFrames: video.moving ? ++video.frames : video.frames }) as VideoPlaybackQuality
    element.play = vi.fn(async () => { video.paused = false })
    // Where this browser differs.
    for (const [key, value] of Object.entries(browser)) Object.defineProperty(element, key, { value })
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
    expect(page.get('[data-testid=tap-to-listen]').text()).toContain('No sound yet. Tap to listen')
    // An audio context that isn't running measures nothing, whatever it returns.
    await pass(15_000)
    expect(status(page, 'Maya')).toBe('No sound yet')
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

  it('says in its own tile why an iPad sends nothing, until it does', async () => {
    const page = await openTwo()
    await arrive(page, 'Leo')
    BlockedContext.last.allow()
    await pass(2_000)
    const say = (id: string, report: CaptureReport) => roomOf(id).emit('data', encodeCapture(report), undefined, undefined, CAPTURE_TOPIC)
    say('maya', 'blocked')
    await pass(100)
    expect(status(page, 'Maya')).toBe('Needs camera permission')
    expect(tile(page, 'Maya').get('.room-tile__reason').text()).toContain('Maya needs camera permission')
    expect(status(page, 'Leo')).toBe('Live')
    expect(tile(page, 'Leo').find('.room-tile__reason').exists()).toBe(false)
    say('maya', 'failed')
    await pass(100)
    expect(status(page, 'Maya')).toBe('Camera or microphone failed')
    // The warning about lost sound is its own, and still comes.
    for (let second = 0; second < 32; second += 3) { say('maya', 'failed'); await pass(3_000) }
    expect(tile(page, 'Maya').get('.room-tile__warning').text()).toContain('Maya: nothing heard since')
    await arrive(page, 'Maya')
    say('maya', 'ready')
    await pass(3_000)
    expect(status(page, 'Maya')).toBe('Live')
    expect(tile(page, 'Maya').find('.room-tile__reason').exists()).toBe(false)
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
    await press(page, 'One room')
    say()
    await pass(100)
    expect(page.text()).not.toContain('needs camera permission')
  })

  it('says when an iPad was last seen, but not that it is off when the list cannot be read', async () => {
    const lastSeenAt = new Date(Date.now() - 5 * 60_000).toISOString()
    api.list.mockImplementation(async () => ({ familyName: '', homeNurseryId: 'maya', canManage: true, nurseries: [{ ...maya, online: false, lastSeenAt }, { ...leo, online: true }] }))
    const page = await openTwo()
    expect(status(page, 'Maya')).toBe('Off · last seen 5 min ago')
    expect(tile(page, 'Maya').get('.room-tile__reason').text()).toContain('Last seen 5 min ago')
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
    expect(page.findAll('.room-tile__name').map(name => name.text())).toEqual(['Zoe', 'Leo'])
    expect(page.get('.two-rooms__sound').text()).toContain('Zoe')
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
    expect(page.find('.room-tile').exists()).toBe(false)
    expect(rooms()).toHaveLength(0)
    expect(page.text()).toContain('This device no longer has access')
  })

  describe('a refused check of the list', () => {
    const no = () => new MonitorApiError(401, 'no')
    const lost = 'This device no longer has access'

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
        native.emit({ ...native.playing, state: 'stopped' })
        api.list.mockRejectedValue(no())
        await pass(66_000)
        expect(native.recheck).not.toHaveBeenCalled()
        expect(page.text()).toContain(lost)
      })
    })
  })

  describe('the single view\'s picture', () => {
    const header = (page: Page) => page.get('main > header').text()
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
      expect(page.get('.nursery-switcher [aria-pressed=true]').text()).toContain('Picture frozen')
      video.moving = true
      await page.findAll('button').find(button => button.text() === 'Restart picture')!.trigger('click')
      await pass(1_500)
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
      expect(page.get('.nursery-switcher [aria-pressed=true]').text()).toContain('Picture not checked')
      expect(page.find('.nursery-switcher__dot--live').exists()).toBe(false)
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
      expect(page.text()).toContain('may turn its screen off by itself')
      await press(page, 'See both rooms')
      expect(page.get('.two-rooms__note').text()).toContain('may turn its screen off by itself')
      wakeLock.request.mockImplementation(async () => Object.assign(new EventTarget(), { release: async () => undefined }))
      await page.get('.room-tile__picture').trigger('click')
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
})
