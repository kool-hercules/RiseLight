// @vitest-environment happy-dom
import { enableAutoUnmount, mount } from '@vue/test-utils'
import { defineComponent, ref } from 'vue'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

// The whole iPad side of leaving LiveKit and coming back, with a stand-in for
// LiveKit, our server and the connection service.

const liveKit = vi.hoisted(() => {
  const track = (kind: string) => ({ kind, stop: vi.fn(), mediaStreamTrack: { muted: false }, attach: vi.fn(), detach: vi.fn(), on: vi.fn() })
  class FakeRoom {
    static all: FakeRoom[] = []
    static fails = false
    static hold: Promise<void> | null = null
    state = 'disconnected'
    handlers = new Map<string, ((...args: unknown[]) => void)[]>()
    remoteParticipants = new Map<string, object>()
    trackPublications = new Map<object, { track: object }>()
    localParticipant = {
      trackPublications: this.trackPublications,
      publishTrack: vi.fn(async (one: object) => { this.trackPublications.set(one, { track: one }) }),
      unpublishTrack: vi.fn(async (one: object) => { this.trackPublications.delete(one) }),
      publishData: vi.fn(async () => undefined), setAttributes: vi.fn(async () => undefined)
    }
    connect = vi.fn(async () => {
      await FakeRoom.hold
      if (FakeRoom.fails) throw new Error('no LiveKit')
      this.state = 'connected'
    })
    disconnect = vi.fn(() => { this.state = 'disconnected' })
    constructor() { FakeRoom.all.push(this) }
    on(event: string, handler: (...args: unknown[]) => void) { this.handlers.set(event, [...this.handlers.get(event) ?? [], handler]); return this }
    emit(event: string, ...args: unknown[]) { for (const handler of this.handlers.get(event) ?? []) handler(...args) }
  }
  return {
    FakeRoom, track, opened: vi.fn(),
    module: {
      Room: FakeRoom, RoomEvent: { ParticipantConnected: 'join', ParticipantDisconnected: 'leave', Reconnecting: 'reconnecting', Reconnected: 'reconnected', Disconnected: 'disconnected' },
      DisconnectReason: { CLIENT_INITIATED: 1 }, Track: { Source: {} }, TrackEvent: {}, VideoPresets: { h720: { resolution: {} } },
      createLocalVideoTrack: vi.fn(async () => track('video')), createLocalAudioTrack: vi.fn(async () => track('audio'))
    }
  }
})
vi.mock('livekit-client', () => liveKit.module)
vi.mock('../utils/nativeMonitorAudio', () => ({ setNativeAudioMode: vi.fn(async () => undefined), usesNativeMonitorAudio: () => false }))
vi.mock('../composables/useMonitorCredential', () => ({
  useMonitorCredential: () => ({ credential: ref({ deviceId: 'nursery', secret: 's', role: 'monitor', monitorId: 'm', householdId: 'h', displayName: 'N' }), load: async () => undefined })
}))
vi.mock('../composables/useMonitorDevices', () => ({
  useMonitorDevices: () => ({ cameraId: ref(null), microphoneId: ref(null), refresh: async () => undefined, selectCamera: vi.fn() })
}))
const api = vi.hoisted(() => ({ getMediaToken: vi.fn(), getConnectionTicket: vi.fn(), checkConnection: vi.fn() }))
vi.mock('../utils/monitorApi', async original => ({ ...await original<typeof import('../utils/monitorApi')>(), ...api }))

// The direct streams themselves are tested in directNursery.test.ts.
const direct = vi.hoisted(() => ({ phones: (_devices: string[], _complete: boolean, _sound: boolean): void => undefined }))
vi.mock('../utils/direct/nursery', () => ({
  createDirectNursery: ({ onPhones }: { onPhones: typeof direct.phones }) => {
    direct.phones = onPhones
    return { opened: vi.fn(), recheck: vi.fn(), allow: vi.fn(), tell: vi.fn(), asking: vi.fn(), close: vi.fn() }
  }
}))

import { SLOW_RETURN_MS, useMonitorPublisher } from '../composables/useMonitorPublisher'
import { ANSWER_LIMITS_MS, ROOM_LIMIT_MS } from '../utils/inLimit'
import { forgetCaptureMemoryForTests } from '../utils/capturePermission'
import { CHECK_EVERY_MS, QUIET_MS, TICK_MS, UNSEEN_MS } from '../utils/connection/idleRest'
import { nurseryStatus } from '../utils/nurseryStatus'

enableAutoUnmount(afterEach)

/** The service: answers pings and `sleep`, as the real one does. */
class Service {
  static all: Service[] = []
  static get last() { return Service.all.at(-1)! }
  readyState = 1
  said: { type: string; wakeId?: string }[] = []
  onmessage: ((event: { data: string }) => void) | null = null
  onclose: ((event: { code: number }) => void) | null = null
  constructor() {
    Service.all.push(this)
    queueMicrotask(() => this.tell({ type: 'welcome' }))
  }
  tell(message: object) { this.onmessage?.({ data: JSON.stringify(message) }) }
  send(text: string) {
    if (text === 'ping') return void queueMicrotask(() => this.onmessage?.({ data: 'pong' }))
    const message = JSON.parse(text)
    this.said.push(message)
    if (message.type === 'sleep') queueMicrotask(() => this.tell({ type: 'sleep-ok' }))
  }
  close() { this.readyState = 3 }
  crash() { this.readyState = 3; this.onclose?.({ code: 1006 }) }
}
const said = () => Service.all.flatMap(socket => socket.said.map(({ type }) => type))
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms)
const room = () => liveKit.FakeRoom.all.at(-1)!
const visible = (value: boolean) => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: value ? 'visible' : 'hidden' })
  document.dispatchEvent(new Event('visibilitychange'))
}

const nursery = async () => {
  let publisher!: ReturnType<typeof useMonitorPublisher>
  const settings = ref({ monitorEnabled: true })
  mount(defineComponent({ setup() { publisher = useMonitorPublisher(settings as never); return () => null } }))
  await pass(1_000)
  expect(room().state).toBe('connected')
  const light = () => nurseryStatus({
    setUp: true, phones: 1, connection: publisher.state.value, viewerCount: publisher.viewerCount.value, publishing: publisher.publishing.value,
    capture: publisher.capture.value, asking: publisher.asking.value, failed: publisher.failed.value, error: publisher.error.value
  }).title
  return { publisher, settings, light }
}
const sleeping = async () => {
  const pad = await nursery()
  await pass(UNSEEN_MS + 2 * TICK_MS)
  expect(pad.publisher.state.value).toBe('asleep')
  return pad
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('WebSocket', Service)
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('AppleWebKit/605.1.15 Chrome/143.0.0.0 Safari/604.1')
  vi.spyOn(navigator.permissions, 'query').mockResolvedValue({ state: 'granted' } as PermissionStatus)
  localStorage.clear()
  forgetCaptureMemoryForTests()
  Service.all = []
  Object.assign(liveKit.FakeRoom, { all: [], fails: false, hold: null })
  api.getMediaToken.mockReset().mockResolvedValue({ token: 'jwt', wsUrl: 'wss://test', nursery: { id: 'm', displayName: 'Maya' }, idle: true })
  api.getConnectionTicket.mockReset().mockResolvedValue({ enabled: true, url: 'wss://service.test', ticket: 't', pass: 'p' })
  api.checkConnection.mockReset().mockImplementation(async () => { Service.last.tell({ type: 'checked' }); return { reached: true } })
})
afterEach(() => {
  visible(true)
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('an iPad nobody watches', () => {
  it('stays in LiveKit, without a line or a check, where the family is not listed', async () => {
    api.getMediaToken.mockResolvedValue({ token: 'jwt', wsUrl: 'wss://test', nursery: { id: 'm', displayName: 'Maya' } })
    const { publisher } = await nursery()
    await pass(3 * 60 * 60_000)
    expect(publisher.state.value).toBe('connected')
    expect(liveKit.FakeRoom.all).toHaveLength(1)
    expect(Service.all).toHaveLength(0)
    expect(api.checkConnection).not.toHaveBeenCalled()
  })

  it('leaves, says Ready, and opens nothing', async () => {
    const { light } = await sleeping()
    expect(room().disconnect).toHaveBeenCalledTimes(1)
    expect(said()).toEqual(['sleep'])
    expect(light()).toBe('Ready')
    await pass(60 * 60_000)
    expect(liveKit.FakeRoom.all).toHaveLength(1)
    expect(liveKit.module.createLocalVideoTrack).not.toHaveBeenCalled()
  })

  it('comes when called, answers the call once it is there, and leaves again after', async () => {
    const { publisher, light } = await sleeping()
    let let_in = (): void => undefined
    liveKit.FakeRoom.hold = new Promise(resolve => { let_in = resolve })
    Service.last.tell({ type: 'wake', wakeId: 'w' })
    await pass(500)
    expect(light()).toBe('Ready')
    expect(Service.last.said).toEqual([{ type: 'sleep' }, { type: 'awake' }])
    let_in()
    await pass(0)
    expect(publisher.state.value).toBe('connected')
    expect(Service.last.said.at(-1)).toEqual({ type: 'awake', wakeId: 'w' })
    room().remoteParticipants.set('phone:video', {})
    room().emit('join')
    await pass(100)
    expect(light()).toBe('Streaming')
    await pass(UNSEEN_MS)
    room().remoteParticipants.clear()
    room().emit('leave', {}, 1)
    await pass(QUIET_MS - TICK_MS)
    expect(publisher.state.value).toBe('connected')
    await pass(3 * TICK_MS)
    expect(publisher.state.value).toBe('asleep')
  })

  it('stays in LiveKit once its microphone was found to send nothing, and leaves after one that works was heard', async () => {
    let [bytes, more] = [0, 0]
    liveKit.module.createLocalAudioTrack.mockImplementation(async () => Object.assign(liveKit.track('audio'), { getSenderStats: async () => ({ bytesSent: bytes += more }) }))
    onTestFinished(() => { liveKit.module.createLocalAudioTrack.mockImplementation(async () => liveKit.track('audio')) })
    const { publisher } = await nursery()
    const watched = async (ms: number) => {
      room().remoteParticipants.set('phone:video', {})
      room().emit('join')
      await pass(ms)
      room().remoteParticipants.clear()
      room().emit('leave', {}, 1)
    }
    await watched(30_000)
    expect(publisher.failed.value).toBe(true)
    await pass(2 * UNSEEN_MS)
    expect(publisher.state.value).toBe('connected')
    expect(said()).not.toContain('sleep')
    more = 40
    await watched(30_000)
    expect(publisher.failed.value).toBe(false)
    await pass(2 * UNSEEN_MS)
    expect(publisher.state.value).toBe('asleep')
    // Asleep it sends nothing on purpose: no fault, then or when it is called.
    expect(publisher.failed.value).toBe(false)
    Service.last.tell({ type: 'wake', wakeId: 'w' })
    await pass(1_000)
    room().remoteParticipants.set('phone:video', {})
    room().emit('join')
    await pass(30_000)
    expect(publisher.failed.value).toBe(false)
    expect(publisher.publishing.value).toBe(true)
  })

  it('waits longer after a phone that LiveKit lost', async () => {
    const { publisher } = await nursery()
    await pass(UNSEEN_MS - 60_000)
    room().emit('leave', {}, undefined)
    await pass(UNSEEN_MS - TICK_MS)
    expect(publisher.state.value).toBe('connected')
    await pass(3 * TICK_MS)
    expect(publisher.state.value).toBe('asleep')
  })

  it('says so when it is called and cannot get into LiveKit, and keeps trying', async () => {
    const { publisher, light } = await sleeping()
    liveKit.FakeRoom.fails = true
    Service.last.tell({ type: 'wake', wakeId: 'w' })
    await pass(100)
    expect(light()).toBe('Reconnecting…')
    expect(Service.last.said).not.toContainEqual({ type: 'awake', wakeId: 'w' })
    liveKit.FakeRoom.fails = false
    await pass(5_000)
    expect(publisher.state.value).toBe('connected')
    expect(Service.last.said.at(-1)).toEqual({ type: 'awake', wakeId: 'w' })
  })

  it('stops saying Ready when coming back takes long', async () => {
    const { light } = await sleeping()
    liveKit.FakeRoom.hold = new Promise(() => undefined)
    Service.last.tell({ type: 'wake', wakeId: 'w' })
    await pass(SLOW_RETURN_MS + 100)
    expect(light()).toBe('Connecting…')
  })

  it('gets back although our server never answers its first request, and ignores a late answer', async () => {
    const { publisher, light } = await sleeping()
    const rooms = liveKit.FakeRoom.all.length
    let answerLate!: (media: object) => void
    api.getMediaToken.mockImplementationOnce(() => new Promise(resolve => { answerLate = resolve }))
    Service.last.tell({ type: 'wake', wakeId: 'w' })
    await pass(ANSWER_LIMITS_MS[0] + 100)
    expect(light()).toBe('Reconnecting…')
    expect(api.getMediaToken.mock.calls.at(-1)![3].aborted).toBe(true)
    await pass(2_000)
    expect(publisher.state.value).toBe('connected')
    expect(Service.last.said.at(-1)).toEqual({ type: 'awake', wakeId: 'w' })
    const own = room()
    answerLate({ token: 'late', wsUrl: 'wss://late', nursery: { id: 'other', displayName: 'Other' } })
    await pass(60_000)
    expect(liveKit.FakeRoom.all).toHaveLength(rooms + 1)
    expect(room()).toBe(own)
    expect(own.disconnect).not.toHaveBeenCalled()
    expect(publisher.state.value).toBe('connected')
  })

  it.each([17, 25, 40])('gets back although every answer takes %s seconds, into one room', async seconds => {
    const { publisher } = await sleeping()
    const rooms = liveKit.FakeRoom.all.length
    api.getMediaToken.mockImplementation(() => new Promise(resolve => setTimeout(() => resolve({ token: 'jwt', wsUrl: 'wss://test', nursery: { id: 'm', displayName: 'Maya' }, idle: true }), seconds * 1_000)))
    Service.last.tell({ type: 'wake', wakeId: 'w' })
    await pass(((seconds > 30 ? 15 + 30 + 6 : 15 + 3) + seconds) * 1_000)
    expect(publisher.state.value).toBe('connected')
    expect(liveKit.FakeRoom.all).toHaveLength(rooms + 1)
  })

  it('gets back although no request is answered for a while', async () => {
    const { publisher } = await sleeping()
    api.getMediaToken.mockImplementation(() => new Promise(() => undefined))
    Service.last.tell({ type: 'wake', wakeId: 'w' })
    await pass(5 * 60_000)
    expect(publisher.state.value).not.toBe('connected')
    api.getMediaToken.mockResolvedValue({ token: 'jwt', wsUrl: 'wss://test', nursery: { id: 'm', displayName: 'Maya' }, idle: true })
    await pass(ANSWER_LIMITS_MS[2] + 31_000)
    expect(publisher.state.value).toBe('connected')
  })

  it('gets back although LiveKit neither lets it in nor refuses, and stays out of that room if it opens late', async () => {
    const { publisher } = await sleeping()
    let let_in = (): void => undefined
    liveKit.FakeRoom.hold = new Promise(resolve => { let_in = resolve })
    Service.last.tell({ type: 'wake', wakeId: 'w' })
    await pass(1_000)
    const stuck = room()
    liveKit.FakeRoom.hold = null
    await pass(ROOM_LIMIT_MS + 2_000)
    expect(stuck.disconnect).toHaveBeenCalled()
    expect(room()).not.toBe(stuck)
    expect(publisher.state.value).toBe('connected')
    const own = room()
    let_in()
    await pass(60_000)
    expect(room()).toBe(own)
    expect(own.disconnect).not.toHaveBeenCalled()
    expect(publisher.state.value).toBe('connected')
  })

  it('lets LiveKit take its time, as it does when it tries one region after another', async () => {
    const { publisher } = await sleeping()
    let let_in = (): void => undefined
    liveKit.FakeRoom.hold = new Promise(resolve => { let_in = resolve })
    Service.last.tell({ type: 'wake', wakeId: 'w' })
    await pass(2 * 60_000)
    const slow = room()
    let_in()
    await pass(0)
    expect(publisher.state.value).toBe('connected')
    expect(room()).toBe(slow)
    await pass(ROOM_LIMIT_MS)
    expect(slow.disconnect).not.toHaveBeenCalled()
  })

  it('never cuts LiveKit off where the family is not listed', async () => {
    api.getMediaToken.mockResolvedValue({ token: 'jwt', wsUrl: 'wss://test', nursery: { id: 'm', displayName: 'Maya' } })
    let let_in = (): void => undefined
    liveKit.FakeRoom.hold = new Promise(resolve => { let_in = resolve })
    let publisher!: ReturnType<typeof useMonitorPublisher>
    mount(defineComponent({ setup() { publisher = useMonitorPublisher(ref({ monitorEnabled: true }) as never); return () => null } }))
    await pass(10 * ROOM_LIMIT_MS)
    expect(liveKit.FakeRoom.all).toHaveLength(1)
    expect(room().disconnect).not.toHaveBeenCalled()
    let_in()
    await pass(0)
    expect(publisher.state.value).toBe('connected')
  })

  it.each<[string, () => void, number]>([
    ['the service restarts', () => Service.last.crash(), 100],
    ['someone loses access', () => Service.last.onclose?.({ code: 4003 }), 100],
    ['the page is hidden', () => visible(false), TICK_MS],
    ['the iPad goes offline', () => { vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false) }, TICK_MS],
    ['the camera is taken away in Settings', () => { vi.mocked(navigator.permissions.query).mockResolvedValue({ state: 'denied' } as PermissionStatus) }, 60_000 + TICK_MS],
    ['the family is switched off', () => { api.checkConnection.mockResolvedValue({ reached: false }) }, CHECK_EVERY_MS + 10_000]
  ])('goes back by itself when %s', async (_what, change, within) => {
    await sleeping()
    change()
    await pass(within)
    expect(liveKit.FakeRoom.all.length).toBeGreaterThan(1)
    expect(room().state).toBe('connected')
  })

  it.each(['ask', 'refused'])('never leaves while the camera might not open: %s', async why => {
    vi.mocked(navigator.permissions.query).mockResolvedValue({ state: why === 'ask' ? 'prompt' : 'denied' } as PermissionStatus)
    const { publisher } = await nursery()
    await pass(60 * 60_000)
    expect(publisher.state.value).toBe('connected')
    expect(api.checkConnection).not.toHaveBeenCalled()
  })

  it('ends its line and never comes back once the monitor is switched off', async () => {
    const { publisher, settings } = await sleeping()
    settings.value.monitorEnabled = false
    await pass(60 * 60_000)
    expect(publisher.state.value).toBe('disabled')
    expect(Service.last.readyState).toBe(3)
    expect(liveKit.FakeRoom.all).toHaveLength(1)
  })

  it.each([['only the sound, as with the iPhone app locked', false], ['the picture and the sound', true]])(
    'stays while a phone on the home Wi-Fi gets %s, and leaves after', async (_what, complete) => {
      vi.stubGlobal('RTCPeerConnection', class { static generateCertificate = async () => { throw new Error('not needed here') } })
      api.getMediaToken.mockResolvedValue({ token: 'jwt', wsUrl: 'wss://test', nursery: { id: 'm', displayName: 'Maya' }, direct: true, idle: true })
      const { publisher } = await nursery()
      direct.phones(['phone'], complete, true)
      expect(publisher.viewerCount.value).toBe(1)
      await pass(60 * 60_000)
      expect(publisher.state.value).toBe('connected')
      expect(said()).not.toContain('sleep')
      direct.phones([], false, false)
      await pass(QUIET_MS + 3 * TICK_MS)
      expect(publisher.state.value).toBe('asleep')
      // It answers the next one from its sleep, and is back for whoever needs LiveKit.
      direct.phones(['phone'], complete, true)
      await pass(1_000)
      expect(publisher.state.value).toBe('connected')
    })

  it('counts its calls: 30 checks an hour, and nothing else', async () => {
    await sleeping()
    const before = [api.getMediaToken, api.getConnectionTicket].map(call => call.mock.calls.length)
    api.checkConnection.mockClear()
    await pass(60 * 60_000)
    expect(api.checkConnection).toHaveBeenCalledTimes(30)
    expect([api.getMediaToken, api.getConnectionTicket].map(call => call.mock.calls.length)).toEqual(before)
  })
})
