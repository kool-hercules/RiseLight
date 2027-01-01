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
  /** What LiveKit makes of a copy it is given. */
  class SharedTrack {
    on = vi.fn()
    constructor(readonly mediaStreamTrack: { stop: () => void }) {}
    stop() { this.mediaStreamTrack.stop() }
  }
  return {
    FakeRoom, track, opened: vi.fn(),
    module: {
      Room: FakeRoom, LocalAudioTrack: SharedTrack, LocalVideoTrack: SharedTrack, RoomEvent: { ParticipantConnected: 'join', ParticipantDisconnected: 'leave', Reconnecting: 'reconnecting', Reconnected: 'reconnected', Disconnected: 'disconnected' },
      DisconnectReason: { CLIENT_INITIATED: 1 }, Track: { Source: {} }, TrackEvent: {}, VideoPresets: { h720: { resolution: {} } },
      createLocalVideoTrack: vi.fn(async () => track('video')), createLocalAudioTrack: vi.fn(async () => track('audio'))
    }
  }
})
vi.mock('livekit-client', () => liveKit.module)
vi.mock('../utils/nativeMonitorAudio', () => ({ setNativeAudioMode: vi.fn(async () => undefined), usesNativeMonitorAudio: () => false }))
const NURSERY = { deviceId: 'nursery', secret: 's', role: 'monitor', monitorId: 'm', householdId: 'h', displayName: 'N' }
const stored = ref<typeof NURSERY | null>(NURSERY)
vi.mock('../composables/useMonitorCredential', () => ({
  useMonitorCredential: () => ({ credential: stored, load: async () => undefined })
}))
vi.mock('../composables/useMonitorDevices', () => ({
  useMonitorDevices: () => ({ cameraId: ref(null), microphoneId: ref(null), refresh: async () => undefined, selectCamera: vi.fn() })
}))
const api = vi.hoisted(() => ({ getMediaToken: vi.fn(), getConnectionTicket: vi.fn(), checkConnection: vi.fn(), sendRoomNotice: vi.fn() }))
vi.mock('../utils/monitorApi', async original => ({ ...await original<typeof import('../utils/monitorApi')>(), ...api }))

// The direct streams themselves are tested in directNursery.test.ts.
const direct = vi.hoisted(() => ({ phones: (_devices: string[], _complete: boolean, _sound: boolean): void => undefined }))
vi.mock('../utils/direct/nursery', () => ({
  createDirectNursery: ({ onPhones }: { onPhones: typeof direct.phones }) => {
    direct.phones = onPhones
    return { opened: vi.fn(), recheck: vi.fn(), allow: vi.fn(), tell: vi.fn(), asking: vi.fn(), close: vi.fn() }
  }
}))

// Listening itself is tested in roomNotice*.test.ts and e2e/roomNotice.spec.ts.
const notice = vi.hoisted(() => ({ made: 0, stopped: 0, used: { audio: null, video: null } as Record<string, { readyState: string } | null>, state: (_state: object): void => undefined, tell: (_notice: string): void => undefined }))
vi.mock('../utils/roomNotice/roomNotice', () => ({
  createRoomNotice: ({ onState, tell }: { onState: (state: object) => void; tell: (notice: string) => void }) => {
    notice.made++
    notice.tell = tell
    let last: object = { hears: false, sees: false }
    notice.state = state => { last = state; onState(state) }
    return { use: (kind: string, track: { readyState: string } | null) => {
      notice.used[kind] = track
      // As the real one: none gives nothing, and nothing is known of a new one.
      notice.state({ ...last, [kind === 'audio' ? 'hears' : 'sees']: track ? null : false })
    }, relearn: vi.fn(), lookAfresh: vi.fn(), stop: () => { notice.stopped++ } }
  }
}))
vi.mock('../utils/silentSound', () => ({ isSilent: async () => false }))

import { SLOW_RETURN_MS, useMonitorPublisher } from '../composables/useMonitorPublisher'
import { ROOM_LIMIT_MS, TOKEN_LIMIT_MS } from '../utils/inLimit'
import { forgetCaptureMemoryForTests } from '../utils/capturePermission'
import { CHECK_EVERY_MS, QUIET_MS, TICK_MS, UNSEEN_MS } from '../utils/connection/idleRest'
import { nurseryStatus } from '../utils/nurseryStatus'
import { MonitorApiError } from '../utils/monitorApi'
import { noticeSign, noticeTrouble } from '../utils/roomNotice/noticeSign'

enableAutoUnmount(afterEach)

/** The service: answers pings and `sleep`, as the real one does. */
class Service {
  static all: Service[] = []
  static get last() { return Service.all.at(-1)! }
  readyState = 1
  said: { type: string; wakeId?: string; capture?: string }[] = []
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
    if (message.type === 'sleep') queueMicrotask(() => this.tell({ type: 'sleep-ok', capture: message.capture }))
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
    capture: publisher.capture.value, asking: publisher.asking.value, failed: publisher.failed.value, error: publisher.error.value,
    notice: noticeSign(publisher.noticesHere.value, true), noticeTrouble: noticeTrouble(publisher.noticesHere.value)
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
  stored.value = NURSERY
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
    await pass(TOKEN_LIMIT_MS + 100)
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

  it('gets back although no request is answered for a while', async () => {
    const { publisher } = await sleeping()
    api.getMediaToken.mockImplementation(() => new Promise(() => undefined))
    Service.last.tell({ type: 'wake', wakeId: 'w' })
    await pass(5 * 60_000)
    expect(publisher.state.value).not.toBe('connected')
    api.getMediaToken.mockResolvedValue({ token: 'jwt', wsUrl: 'wss://test', nursery: { id: 'm', displayName: 'Maya' }, idle: true })
    await pass(TOKEN_LIMIT_MS + 31_000)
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

describe('an iPad that phones want to be told by', () => {
  /** A camera or microphone that can be shared; `on` counts those running. */
  class Device extends EventTarget {
    static on = new Set<Device>()
    muted = false
    readyState = 'live'
    constructor(readonly kind: string) { super(); Device.on.add(this) }
    clone() { return Object.assign(new Device(this.kind), { muted: this.muted }) }
    stop() { this.readyState = 'ended'; Device.on.delete(this) }
  }
  const running = () => [...new Set([...Device.on].map(({ kind }) => kind))].sort()
  const open = (kind: string) => async () => {
    const device = new Device(kind)
    return { ...liveKit.track(kind), mediaStreamTrack: device, stop: () => device.stop() }
  }
  const { createLocalAudioTrack: microphone, createLocalVideoTrack: camera } = liveKit.module
  const chosen = (notices?: string) => api.getMediaToken.mockResolvedValue({ token: 'jwt', wsUrl: 'wss://test', nursery: { id: 'm', displayName: 'Maya' }, idle: true, notices })
  const sign = ({ noticesHere }: ReturnType<typeof useMonitorPublisher>) => noticeSign(noticesHere.value, true)
  const refuse = async () => { throw Object.assign(new Error('no'), { name: 'NotAllowedError' }) }

  beforeEach(() => {
    Device.on.clear()
    Object.assign(notice, { made: 0, stopped: 0, used: { audio: null, video: null } })
    microphone.mockClear().mockImplementation(open('audio') as never)
    camera.mockClear().mockImplementation(open('video') as never)
    onTestFinished(() => {
      microphone.mockImplementation(async () => liveKit.track('audio'))
      camera.mockImplementation(async () => liveKit.track('video'))
    })
  })

  it('has nothing on, and no sign, while no phone chose it', async () => {
    const { publisher } = await sleeping()
    expect(notice.made).toBe(0)
    expect(microphone).not.toHaveBeenCalled()
    expect(sign(publisher)).toBeNull()
  })

  it.each([['sound', ['audio']], ['sound and movement', ['audio', 'video']]])('has on only what %s needs, says so, and leaves LiveKit all the same', async (choice, needs) => {
    chosen(choice)
    const { publisher, light } = await sleeping()
    expect(running()).toEqual(needs)
    notice.state({ hears: true, sees: needs.length > 1 })
    expect(sign(publisher)).toMatch(`Alerts are on for ${needs.length > 1 ? 'sound and motion' : 'sound'}.`)
    expect(light()).toBe('Ready')
    await pass(60 * 60_000)
    expect(publisher.state.value).toBe('asleep')
    expect(microphone).toHaveBeenCalledTimes(1)
  })

  it('shares its microphone with a phone that watches, and keeps it after', async () => {
    chosen('sound')
    const { publisher, light } = await sleeping()
    Service.last.tell({ type: 'wake', wakeId: 'w' })
    await pass(1_000)
    room().remoteParticipants.set('phone:video', {})
    room().emit('join')
    await pass(1_000)
    expect(light()).toBe('Streaming')
    expect(running()).toEqual(['audio', 'video'])
    room().remoteParticipants.clear()
    room().emit('leave', {}, 1)
    await pass(1_000)
    expect(running()).toEqual(['audio'])
    expect(notice.used.audio?.readyState).toBe('live')
    expect(microphone).toHaveBeenCalledTimes(1)
    await pass(UNSEEN_MS + 2 * TICK_MS)
    expect(publisher.state.value).toBe('asleep')
  })

  it.each([['breaks', async () => { throw new Error('busy') }], ['is refused', refuse]])('stays out of LiveKit when its microphone %s, shows it, and gets it back by itself', async (_what, fails) => {
    chosen('sound')
    const { publisher, light } = await sleeping()
    microphone.mockImplementation(fails as never)
    for (const device of [...Device.on]) { device.stop(); device.dispatchEvent(new Event('ended')) }
    await pass(10_000)
    expect(light()).toMatch(/^Camera or microphone (failed|blocked)$/)
    expect(sign(publisher)).toBe('No sound alerts right now.')
    expect(Service.last.said.at(-1)).toEqual({ type: 'sleep', capture: _what === 'breaks' ? 'failed' : 'blocked' })
    microphone.mockClear()
    await pass(3 * 60 * 60_000)
    expect(publisher.state.value).toBe('asleep')
    expect(liveKit.FakeRoom.all).toHaveLength(1)
    // Less and less often.
    expect(microphone.mock.calls.length).toBeLessThan(30)
    microphone.mockImplementation(open('audio') as never)
    await pass(11 * 60_000)
    expect(running()).toEqual(['audio'])
    // Open proves nothing yet.
    expect(light()).toBe('Can’t hear the room')
    notice.state({ hears: true, sees: false })
    expect(light()).toBe('Ready')
    await pass(2 * TICK_MS)
    expect(Service.last.said.at(-1)).toEqual({ type: 'sleep' })
  })

  it('never lets phones read Ready while its microphone is on and gives nothing', async () => {
    chosen('sound')
    await nursery()
    await vi.waitFor(() => expect(running()).toEqual(['audio']))
    const last = () => (room().localParticipant.setAttributes.mock.calls.at(-1) as unknown as [{ capture: string }])[0].capture
    notice.state({ hears: true, sees: false })
    await pass(0)
    expect(last()).toBe('ready')
    notice.state({ hears: false, sees: false })
    await pass(0)
    expect(last()).toBe('failed')
    await pass(UNSEEN_MS + 2 * TICK_MS)
    expect(Service.last.said.at(-1)).toEqual({ type: 'sleep', capture: 'failed' })
    notice.state({ hears: true, sees: false })
    await pass(2 * TICK_MS)
    expect(Service.last.said.at(-1)).toEqual({ type: 'sleep' })
  })

  it.each([['sound', 'audio', 'failed'], ['sound and movement', 'video', 'camera']] as const)('never reads Ready between the attempts of one that opens and stops again: %s, %s', async (choice, kind, word) => {
    chosen(choice)
    const { light } = await sleeping()
    notice.state({ hears: true, sees: true })
    expect(light()).toBe('Ready')
    const heardOf = () => Service.last.said.filter(({ type }) => type === 'sleep').at(-1)!.capture
    const stop = () => { for (const device of [...Device.on]) if (device.kind === kind) { device.stop(); device.dispatchEvent(new Event('ended')) } }
    stop()
    await pass(2 * TICK_MS)
    let opened = 0
    for (let second = 0; second < 2 * 60 * 60; second += 5) {
      await pass(5_000)
      expect(heardOf(), `after ${second} s`).toBe(word)
      expect(light(), `after ${second} s`).not.toBe('Ready')
      if (!running().includes(kind)) continue
      // Just open: nothing has been heard or seen yet.
      opened++
      stop()
    }
    expect(opened).toBeGreaterThan(5)
  })

  it('never reads Ready while the microphone stays muted and is opened afresh again and again', async () => {
    chosen('sound')
    const muted = async () => { const track = await open('audio')(); track.mediaStreamTrack.muted = true; return track }
    const { light } = await sleeping()
    notice.state({ hears: true, sees: null })
    microphone.mockClear().mockImplementation(muted as never)
    const [source] = [...Device.on].filter(device => device.kind === 'audio')
    source.muted = true
    source.dispatchEvent(new Event('mute'))
    notice.state({ hears: false, sees: false })
    await pass(2 * TICK_MS)
    let used = notice.used.audio
    let replaced = 0
    for (let second = 0; second < 2 * 60 * 60; second++) {
      await pass(1_000)
      if (notice.used.audio !== used) {
        used = notice.used.audio
        replaced++
      }
      expect(light(), `after ${second} s`).not.toBe('Ready')
      expect(Service.last.said.filter(({ type }) => type === 'sleep').at(-1)!.capture, `after ${second} s`).toBe('failed')
    }
    expect(replaced).toBeGreaterThan(5)
  })

  it('tells phones that a tap is needed, not that the camera failed, when only the camera still has to be allowed', async () => {
    chosen('sound and movement')
    vi.mocked(navigator.permissions.query).mockImplementation(async ({ name }) => ({ state: (name as string) === 'camera' ? 'prompt' : 'granted' }) as PermissionStatus)
    const { publisher } = await nursery()
    await pass(10_000)
    notice.state({ hears: true, sees: false })
    await pass(0)
    expect(running()).toEqual(['audio'])
    expect(sign(publisher)).toBe('Sound alerts only. Mic is on.')
    expect(room().localParticipant.setAttributes.mock.calls.at(-1)).toEqual([{ capture: 'ask' }])
  })

  it('has no trouble left from choosing another camera, a phone that watches, a hidden page, or Off', async () => {
    chosen('sound and movement')
    const { publisher, light } = await nursery()
    await vi.waitFor(() => expect(running()).toEqual(['audio', 'video']))
    notice.state({ hears: true, sees: true })
    await publisher.flipCamera()
    expect(light()).toBe('Ready')
    await pass(30_000)
    expect(running()).toEqual(['audio', 'video'])
    notice.state({ hears: true, sees: true })
    room().remoteParticipants.set('phone:video', {})
    room().emit('join')
    await pass(5_000)
    room().remoteParticipants.clear()
    room().emit('leave', {}, 1)
    await pass(5_000)
    expect(light()).toBe('Ready')
    notice.state({ hears: false, sees: false })
    expect(light()).toBe('Can’t hear or see the room')
    notice.state({ hears: true, sees: true })
    visible(false)
    await pass(1_000)
    expect(running()).toEqual([])
    visible(true)
    await pass(1_000)
    expect(light()).toBe('Ready')
    notice.state({ hears: false, sees: false })
    await pass(0)
    expect(light()).toBe('Can’t hear or see the room')
    expect(room().localParticipant.setAttributes.mock.calls.at(-1)).toEqual([{ capture: 'failed' }])
    chosen()
    void publisher.connect()
    await pass(1_000)
    expect(light()).toBe('Ready')
    chosen('sound')
    void publisher.connect()
    await pass(1_000)
    expect(light()).toBe('Ready')
  })

  it('opens nothing where the browser could ask, and says when it will', async () => {
    chosen('sound')
    vi.mocked(navigator.permissions.query).mockResolvedValue({ state: 'prompt' } as PermissionStatus)
    const { publisher } = await nursery()
    await pass(60_000)
    expect(microphone).not.toHaveBeenCalled()
    expect(sign(publisher)).toBe('No alerts until this says Ready.')
    vi.mocked(navigator.permissions.query).mockResolvedValue({ state: 'granted' } as PermissionStatus)
    await pass(10_000)
    expect(running()).toEqual(['audio'])
  })

  it('still hears when only the camera was refused', async () => {
    chosen('sound and movement')
    camera.mockImplementation(refuse as never)
    const { publisher } = await nursery()
    await pass(10_000)
    notice.state({ hears: true, sees: false })
    expect(running()).toEqual(['audio'])
    expect(sign(publisher)).toBe('Sound alerts only. Mic is on.')
  })

  it.each<[string, (pad: Awaited<ReturnType<typeof nursery>>) => void]>([
    ['Monitor is switched off', ({ settings }) => { settings.value.monitorEnabled = false }],
    ['the page is hidden', () => visible(false)],
    ['its setup is cleared', () => { stored.value = null }],
    ['its setup is cleared, and then it connects', ({ publisher }) => { stored.value = null; void publisher.connect() }],
    ['its setup is cleared while our server answers', ({ publisher }) => { void publisher.connect(); void Promise.resolve().then(() => { stored.value = null }) }],
    ['the last phone chooses Off', ({ publisher }) => { chosen(); void publisher.connect() }],
    ['the iPad is removed from the family', ({ publisher }) => { api.getMediaToken.mockRejectedValue(new MonitorApiError(401, 'no')); void publisher.connect() }]
  ])('turns everything off when %s', async (_what, change) => {
    chosen('sound and movement')
    const pad = await nursery()
    // Loading LiveKit takes real time, which the clock here knows nothing of.
    await vi.waitFor(() => expect(running()).toEqual(['audio', 'video']))
    change(pad)
    await pass(1_000)
    expect(running()).toEqual([])
    await pass(60_000)
    expect(running()).toEqual([])
  })

  describe('tells our server', () => {
    const sent = () => api.sendRoomNotice.mock.calls.map(([, { notice: word }]) => word)
    beforeEach(() => { api.sendRoomNotice.mockReset().mockResolvedValue(undefined) })

    it('of its own room, out of LiveKit, and stays out of it', async () => {
      chosen('sound')
      const { publisher } = await sleeping()
      notice.tell('sound')
      await pass(60_000)
      expect(api.sendRoomNotice.mock.calls).toEqual([[NURSERY, { id: expect.any(String), notice: 'sound' }, expect.anything()]])
      expect(publisher.state.value).toBe('asleep')
      expect(liveKit.FakeRoom.all).toHaveLength(1)
    })

    it.each<[string, (pad: Awaited<ReturnType<typeof nursery>>) => void]>([
      ['the last phone chooses Off', ({ publisher }) => { chosen(); void publisher.connect() }],
      ['Monitor is switched off', ({ settings }) => { settings.value.monitorEnabled = false }],
      ['its setup is cleared', () => { stored.value = null }],
      ['it joins another family', () => { stored.value = { ...NURSERY, monitorId: 'other', householdId: 'others' } }],
      ['somebody watches', () => { room().remoteParticipants.set('phone:video', {}); room().emit('join') }]
    ])('no more once %s', async (_what, change) => {
      chosen('sound')
      const pad = await nursery()
      await vi.waitFor(() => expect(running()).toEqual(['audio']))
      api.sendRoomNotice.mockRejectedValue(new Error('offline'))
      notice.tell('sound')
      await pass(0)
      expect(sent()).toEqual(['sound'])
      change(pad)
      await pass(60_000)
      expect(sent()).toEqual(['sound'])
    })

    it.each<[string, (pad: Awaited<ReturnType<typeof nursery>>) => Promise<void>]>([
      ['somebody looks in for 3 seconds between two tries', async () => {
        room().remoteParticipants.set('phone:video', {})
        room().emit('join')
        await pass(3_000)
        room().remoteParticipants.clear()
        room().emit('leave', {}, 1)
      }],
      ['alerts are off for a moment', async ({ publisher }) => {
        chosen()
        void publisher.connect()
        await pass(500)
        chosen('sound')
        void publisher.connect()
      }]
    ])('nothing old after %s', async (_what, change) => {
      chosen('sound')
      const pad = await nursery()
      await vi.waitFor(() => expect(running()).toEqual(['audio']))
      api.sendRoomNotice.mockRejectedValue(new Error('offline'))
      notice.tell('sound')
      // The second try was after 2 seconds, and the third would be after 7.
      await pass(3_000)
      expect(sent()).toHaveLength(2)
      await change(pad)
      await pass(60_000)
      expect(sent()).toHaveLength(2)
    })

    it('ends a request on its way as soon as somebody watches', async () => {
      chosen('sound')
      await nursery()
      await vi.waitFor(() => expect(running()).toEqual(['audio']))
      api.sendRoomNotice.mockImplementation(() => new Promise(() => undefined))
      notice.tell('sound')
      await pass(0)
      const signal = api.sendRoomNotice.mock.calls[0][2] as AbortSignal
      expect(signal.aborted).toBe(false)
      room().remoteParticipants.set('phone:video', {})
      room().emit('join')
      expect(signal.aborted).toBe(true)
    })

    it('nothing more of movement once phones want only sound', async () => {
      chosen('sound and movement')
      const { publisher } = await nursery()
      await vi.waitFor(() => expect(running()).toEqual(['audio', 'video']))
      api.sendRoomNotice.mockRejectedValue(new Error('offline'))
      notice.tell('motion')
      await pass(0)
      chosen('sound')
      void publisher.connect()
      await pass(60_000)
      expect(sent()).toEqual(['motion'])
    })
  })

  it('goes on without internet', async () => {
    chosen('sound')
    const { publisher } = await nursery()
    api.getMediaToken.mockRejectedValue(new Error('offline'))
    room().state = 'disconnected'
    room().emit('disconnected', 2)
    await pass(60_000)
    expect(publisher.state.value).not.toBe('connected')
    expect(running()).toEqual(['audio'])
    expect(noticeSign(publisher.noticesHere.value, false)).toBe('No alerts until it’s back. Mic is on.')
  })

  it('stops listening for good once Monitor is switched off', async () => {
    chosen('sound')
    const { publisher, settings } = await nursery()
    await vi.waitFor(() => expect(running()).toEqual(['audio']))
    settings.value.monitorEnabled = false
    await pass(0)
    expect(publisher.noticesHere.value.choice).toBe('off')
    expect(notice.stopped).toBe(1)
  })

  it('never asks for the camera twice at once, when the preview opens while it is being opened', async () => {
    chosen('sound and movement')
    let let_in = (): void => undefined
    const held = new Promise<void>(resolve => { let_in = resolve })
    camera.mockImplementationOnce((async () => { await held; return open('video')() }) as never)
    const { publisher } = await nursery()
    await vi.waitFor(() => expect(camera).toHaveBeenCalledTimes(1))
    let before: unknown[] | null = null
    camera.mockImplementation((async () => { before = running(); return open('video')() }) as never)
    const preview = publisher.previewCamera(document.createElement('video'))
    await pass(1_000)
    expect(camera).toHaveBeenCalledTimes(1)
    let_in()
    await preview
    expect(before).toEqual([])
  })

  it('lets go of the camera for the preview on this screen', async () => {
    chosen('sound and movement')
    const { publisher } = await nursery()
    let before: unknown[] = []
    camera.mockImplementation((async () => { before = running(); return open('video')() }) as never)
    await publisher.previewCamera(document.createElement('video'))
    expect(before).toEqual([])
    await publisher.stopCameraPreview()
    await vi.waitFor(() => expect(running()).toEqual(['audio', 'video']), 10_000)
    expect(notice.used.video?.readyState).toBe('live')
  })
})
