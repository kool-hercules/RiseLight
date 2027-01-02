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
    /** What the room says when it is joined. */
    static news: string | undefined
    metadata = FakeRoom.news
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
      Room: FakeRoom, LocalAudioTrack: SharedTrack, LocalVideoTrack: SharedTrack, RoomEvent: { RoomMetadataChanged: 'news', ParticipantConnected: 'join', ParticipantDisconnected: 'leave', Reconnecting: 'reconnecting', Reconnected: 'reconnected', Disconnected: 'disconnected' },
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
  useMonitorDevices: () => ({ cameras: ref([]), cameraId: ref(null), microphoneId: ref(null), refresh: async () => undefined, selectCamera: vi.fn() })
}))
const api = vi.hoisted(() => ({ getMediaToken: vi.fn(), getConnectionTicket: vi.fn(), checkConnection: vi.fn(), sendRoomNotice: vi.fn(), getNoticeChoice: vi.fn(), decidePairing: vi.fn(), getFamilyDevices: vi.fn() }))
vi.mock('../utils/monitorApi', async original => ({ ...await original<typeof import('../utils/monitorApi')>(), ...api }))

// The direct streams themselves are tested in directNursery.test.ts.
const direct = vi.hoisted(() => ({
  phones: (_devices: string[], _complete: boolean, _sound: boolean): void => undefined,
  open: async (_kind: 'audio' | 'video', _gone: () => void): Promise<unknown> => undefined
}))
vi.mock('../utils/direct/nursery', () => ({
  createDirectNursery: ({ onPhones, openMedia }: { onPhones: typeof direct.phones; openMedia: typeof direct.open }) => {
    direct.open = openMedia
    direct.phones = onPhones
    return { opened: vi.fn(), recheck: vi.fn(), allow: vi.fn(), tell: vi.fn(), asking: vi.fn(), close: vi.fn() }
  }
}))

// Listening itself is tested in roomNotice*.test.ts and e2e/roomNotice.spec.ts.
const notice = vi.hoisted(() => ({ made: 0, stopped: 0, used: { audio: null, video: null } as Record<string, { readyState: string } | null>, state: (_state: object): void => undefined, tell: (_notice: string): void => undefined, backOnline: vi.fn() }))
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
    }, relearn: vi.fn(), lookAfresh: vi.fn(), backOnline: notice.backOnline, stop: () => { notice.stopped++ } }
  }
}))
vi.mock('../utils/silentSound', () => ({ isSilent: async () => false }))

import { useMonitorFamily } from '../composables/useMonitorFamily'
import { SLOW_RETURN_MS, useMonitorPublisher } from '../composables/useMonitorPublisher'
import { OFF_HERE_STORAGE_KEY } from '../composables/useRoomNotices'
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
  Object.assign(liveKit.FakeRoom, { all: [], fails: false, hold: null, news: undefined })
  api.getNoticeChoice.mockReset().mockResolvedValue({ noticesAskInMs: 86_400_000 })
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
  /** What phones are told in LiveKit: of the camera, and of alerts. */
  const told = (what: 'capture' | 'notices') => (room().localParticipant.setAttributes.mock.calls as unknown as [Record<string, string>][]).map(([one]) => one[what]).filter(one => one !== undefined).at(-1)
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
    expect(Service.last.said.at(-1)).toEqual({ type: 'sleep', capture: _what === 'breaks' ? 'failed|n-' : 'blocked|n-' })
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
    expect(Service.last.said.at(-1)).toEqual({ type: 'sleep', capture: 'ready|y-' })
  })

  it('never lets phones read Ready while its microphone is on and gives nothing', async () => {
    chosen('sound')
    await nursery()
    await vi.waitFor(() => expect(running()).toEqual(['audio']))
    notice.state({ hears: true, sees: false })
    await pass(0)
    expect([told('capture'), told('notices')]).toEqual(['ready', 'y-'])
    notice.state({ hears: false, sees: false })
    await pass(0)
    expect([told('capture'), told('notices')]).toEqual(['failed', 'n-'])
    await pass(UNSEEN_MS + 2 * TICK_MS)
    expect(Service.last.said.at(-1)).toEqual({ type: 'sleep', capture: 'failed|n-' })
    notice.state({ hears: true, sees: false })
    await pass(2 * TICK_MS)
    expect(Service.last.said.at(-1)).toEqual({ type: 'sleep', capture: 'ready|y-' })
  })

  it.each([['sound', 'audio', 'failed|n-'], ['sound and movement', 'video', 'camera|yn']] as const)('never reads Ready between the attempts of one that opens and stops again: %s, %s', async (choice, kind, word) => {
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
      expect(Service.last.said.filter(({ type }) => type === 'sleep').at(-1)!.capture, `after ${second} s`).toBe('failed|n-')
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
    expect([told('capture'), told('notices')]).toEqual(['ask', 'yn'])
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
    expect([told('capture'), told('notices')]).toEqual(['failed', 'nn'])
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

  describe('turned off on the iPad', () => {
    const on = async () => {
      chosen('sound and movement')
      const pad = await nursery()
      await vi.waitFor(() => expect(running()).toEqual(['audio', 'video']))
      expect(pad.publisher.noticeSwitch.value).toBe('on')
      return pad
    }

    it('has nothing on at once, also without internet, and says so', async () => {
      const { publisher } = await on()
      api.getMediaToken.mockRejectedValue(new Error('offline'))
      room().state = 'disconnected'
      room().emit('disconnected', 2)
      await pass(5_000)
      publisher.turnNotices(false)
      expect([...Device.on]).toEqual([])
      expect(notice.stopped).toBe(1)
      expect(sign(publisher)).toBe('Alerts are turned off here.')
      expect(publisher.noticeSwitch.value).toBe('off')
      await pass(10 * 60_000)
      expect(running()).toEqual([])
    })

    it('stays off through whatever phones choose, and leaves LiveKit as without alerts', async () => {
      const { publisher, light } = await on()
      publisher.turnNotices(false)
      for (const choice of ['sound', undefined, 'sound and movement']) {
        chosen(choice)
        void publisher.connect()
        await pass(1_000)
        expect(running()).toEqual([])
        expect(publisher.noticeSwitch.value).toBe('off')
        expect(sign(publisher)).toBe(choice ? 'Alerts are turned off here.' : null)
      }
      await pass(UNSEEN_MS + 2 * TICK_MS)
      expect(publisher.state.value).toBe('asleep')
      expect(light()).toBe('Ready')
    })

    it('stays off after a reload, and is on again once somebody turns it on there', async () => {
      const first = await on()
      first.publisher.turnNotices(false)
      first.settings.value.monitorEnabled = false
      await pass(1_000)
      microphone.mockClear()
      const { publisher } = await nursery()
      await pass(10_000)
      expect(microphone).not.toHaveBeenCalled()
      expect(publisher.noticeSwitch.value).toBe('off')
      publisher.turnNotices(true)
      await vi.waitFor(() => expect(running()).toEqual(['audio', 'video']))
      expect(localStorage.getItem(OFF_HERE_STORAGE_KEY)).toBeNull()
    })

    it('goes off in another tab too', async () => {
      const { publisher } = await on()
      localStorage.setItem(OFF_HERE_STORAGE_KEY, '1')
      window.dispatchEvent(new StorageEvent('storage', { key: OFF_HERE_STORAGE_KEY }))
      expect(running()).toEqual([])
      expect(publisher.noticeSwitch.value).toBe('off')
    })

    it('is off all the same where it can’t be stored, and says that a reload ends it', async () => {
      const { publisher } = await on()
      vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => { throw new Error('full') }, removeItem: () => undefined })
      publisher.turnNotices(false)
      expect(running()).toEqual([])
      expect(publisher.noticeSwitchForgotten.value).toBe(true)
    })

    it('leaves a phone that watches its picture and sound', async () => {
      const { publisher, light } = await on()
      room().remoteParticipants.set('phone:video', {})
      room().emit('join')
      await pass(5_000)
      expect(light()).toBe('Streaming')
      publisher.turnNotices(false)
      await pass(5_000)
      expect(light()).toBe('Streaming')
      expect(running()).toEqual(['audio', 'video'])
      room().remoteParticipants.clear()
      room().emit('leave', {}, 1)
      await pass(5_000)
      expect(running()).toEqual([])
    })

    it('opens nothing while storage can’t say whether it was turned off, and goes by it once it can', async () => {
      for (const off of [true, false]) {
        chosen('sound and movement')
        const storage = { getItem: (): string | null => { throw new Error('locked') }, setItem: () => undefined, removeItem: () => undefined }
        vi.stubGlobal('localStorage', storage)
        const { publisher, settings } = await nursery()
        await pass(10_000)
        expect(running()).toEqual([])
        expect(publisher.noticeSwitch.value).toBe('unread')
        expect(sign(publisher)).toBe('Alerts are off. What was saved here can’t be read.')
        storage.getItem = ((key: string) => off && key === OFF_HERE_STORAGE_KEY ? '1' : null) as never
        await pass(1_000)
        expect(publisher.noticeSwitch.value).toBe(off ? 'off' : 'on')
        if (off) expect(running()).toEqual([])
        else await vi.waitFor(() => expect(running()).toEqual(['audio', 'video']))
        settings.value.monitorEnabled = false
        await pass(1_000)
      }
    })

    it('reads it again by itself when only the first look failed', async () => {
      chosen('sound')
      const real = localStorage
      let looks = 0
      vi.stubGlobal('localStorage', {
        getItem: (key: string) => { if (key === OFF_HERE_STORAGE_KEY && looks++ === 0) throw new Error('locked'); return real.getItem(key) },
        setItem: (key: string, value: string) => real.setItem(key, value), removeItem: (key: string) => real.removeItem(key)
      })
      const { publisher } = await nursery()
      await vi.waitFor(() => expect(running()).toEqual(['audio']))
      expect(publisher.noticeSwitch.value).toBe('on')
      expect(api.getMediaToken).toHaveBeenCalledTimes(1)
      const before = looks
      await pass(60_000)
      expect(looks).toBe(before)
    })

    it('can be turned on by hand while storage can’t be read', async () => {
      chosen('sound')
      vi.stubGlobal('localStorage', { getItem: () => { throw new Error('locked') }, setItem: () => undefined, removeItem: () => undefined })
      const { publisher } = await nursery()
      publisher.turnNotices(true)
      await vi.waitFor(() => expect(running()).toEqual(['audio']))
      await pass(5_000)
      expect(publisher.noticeSwitch.value).toBe('on')
    })

    const broken = async () => { throw new Error('in use') }
    it.each<[string, () => void]>([
      ['failed', () => { microphone.mockImplementation(broken as never) }],
      ['was refused', () => { microphone.mockImplementation(refuse as never) }]
    ])('has no trouble left from a microphone that %s for alerts alone, and leaves LiveKit', async (_what, breaks) => {
      for (const byPhone of [false, true]) {
        chosen('sound')
        breaks()
        const { publisher, settings, light } = await nursery()
        await vi.waitFor(() => expect(publisher.failed.value || publisher.capture.value === 'blocked').toBe(true))
        if (byPhone) { chosen(); void publisher.connect() } else publisher.turnNotices(false)
        await pass(1_000)
        expect(publisher.failed.value).toBe(false)
        expect(publisher.capture.value).toBe('ready')
        await pass(UNSEEN_MS + 2 * TICK_MS)
        expect(publisher.state.value).toBe('asleep')
        expect(light()).toBe('Ready')
        settings.value.monitorEnabled = false
        await pass(1_000)
        localStorage.clear()
      }
    })

    it('has no trouble left from a microphone that another app took from alerts alone', async () => {
      const { publisher } = await on()
      const [source] = [...Device.on].filter(device => device.kind === 'audio')
      microphone.mockImplementation(broken as never)
      source.muted = true
      source.dispatchEvent(new Event('mute'))
      await vi.waitFor(() => expect(publisher.failed.value).toBe(true), 20_000)
      publisher.turnNotices(false)
      await pass(1_000)
      expect(publisher.failed.value).toBe(false)
    })

    it('has no trouble left from a microphone that fails only after that', async () => {
      chosen('sound')
      let fail = (): void => undefined
      microphone.mockImplementation((() => new Promise((_, reject) => { fail = () => reject(new Error('in use')) })) as never)
      const { publisher } = await nursery()
      await vi.waitFor(() => expect(microphone).toHaveBeenCalled())
      publisher.turnNotices(false)
      fail()
      await pass(1_000)
      expect(publisher.failed.value).toBe(false)
    })

    it('keeps the trouble a phone that watched had too', async () => {
      chosen('sound')
      microphone.mockImplementation(broken as never)
      const { publisher, light } = await nursery()
      await vi.waitFor(() => expect(publisher.failed.value).toBe(true))
      room().remoteParticipants.set('phone:video', {})
      room().emit('join')
      await pass(5_000)
      room().remoteParticipants.clear()
      room().emit('leave', {}, 1)
      await pass(60_000)
      publisher.turnNotices(false)
      await pass(1_000)
      expect(publisher.failed.value).toBe(true)
      expect(light()).toBe('Camera or microphone failed')
    })

    it('keeps the trouble that a phone on the home Wi-Fi had too', async () => {
      vi.stubGlobal('RTCPeerConnection', class { static generateCertificate = async () => { throw new Error('not needed here') } })
      api.getMediaToken.mockResolvedValue({ token: 'jwt', wsUrl: 'wss://test', nursery: { id: 'm', displayName: 'Maya' }, direct: true, idle: true, notices: 'sound' })
      microphone.mockImplementation(broken as never)
      const { publisher, light } = await nursery()
      await vi.waitFor(() => expect(publisher.failed.value).toBe(true))
      await expect(direct.open('audio', () => undefined)).rejects.toThrow('in use')
      publisher.turnNotices(false)
      await pass(1_000)
      expect(publisher.failed.value).toBe(true)
      expect(light()).not.toBe('Ready')
    })

    it('keeps the trouble that the preview on this screen had too', async () => {
      chosen('sound and movement')
      camera.mockImplementation(broken as never)
      const { publisher, light } = await nursery()
      await vi.waitFor(() => expect(publisher.failed.value).toBe(true))
      await publisher.previewCamera(document.createElement('video'))
      publisher.turnNotices(false)
      await pass(1_000)
      expect(publisher.failed.value).toBe(true)
      expect(light()).not.toBe('Ready')
    })

    it('has nothing to turn off while no phone chose it', async () => {
      const { publisher } = await nursery()
      expect(publisher.noticeSwitch.value).toBeNull()
    })
  })

  describe('tells our server', () => {
    const sent = () => api.sendRoomNotice.mock.calls.map(([, { notice: word }]) => word)
    beforeEach(() => { api.sendRoomNotice.mockReset().mockResolvedValue({ taken: true, notices: 'sound', noticesAskInMs: 86_400_000 }) })

    it('of its own room, out of LiveKit, and stays out of it', async () => {
      chosen('sound')
      const { publisher } = await sleeping()
      notice.tell('sound')
      await pass(60_000)
      expect(api.sendRoomNotice.mock.calls).toEqual([[NURSERY, { id: expect.any(String), notice: 'sound' }, expect.anything()]])
      expect(publisher.state.value).toBe('asleep')
      expect(liveKit.FakeRoom.all).toHaveLength(1)
    })

    it.each([['', false], [', also where phones are streamed to directly', true]])('once more when the internet is back, in LiveKit or out of it%s', async (_where, direct) => {
      if (direct) vi.stubGlobal('RTCPeerConnection', class { static generateCertificate = async () => { throw new Error('not needed here') } })
      chosen('sound')
      if (direct) api.getMediaToken.mockResolvedValue({ ...await api.getMediaToken(), direct: true })
      const { publisher } = await nursery()
      await vi.waitFor(() => expect(running()).toEqual(['audio']))
      notice.backOnline.mockClear()
      room().emit('reconnecting')
      await pass(0)
      expect(notice.backOnline).not.toHaveBeenCalled()
      room().emit('reconnected')
      await pass(0)
      expect(notice.backOnline).toHaveBeenCalled()
      await pass(UNSEEN_MS + 2 * TICK_MS)
      expect(publisher.state.value).toBe('asleep')
      notice.backOnline.mockClear()
      // Before it is in LiveKit again, which takes longer.
      liveKit.FakeRoom.hold = new Promise(() => undefined)
      Service.last.crash()
      expect(notice.backOnline).not.toHaveBeenCalled()
      await pass(3_000)
      expect(publisher.state.value).not.toBe('connected')
      expect(notice.backOnline).toHaveBeenCalled()
    })

    it.each<[string, (pad: Awaited<ReturnType<typeof nursery>>) => void]>([
      ['alerts are turned off here', ({ publisher }) => { publisher.turnNotices(false) }],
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
      }],
      ['alerts are turned off here for a moment', async ({ publisher }) => { publisher.turnNotices(false); await pass(100); publisher.turnNotices(true) }]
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

    it('and says so, here and to phones, when it passes on no more for now', async () => {
      chosen('sound')
      const { publisher } = await nursery()
      await vi.waitFor(() => expect(running()).toEqual(['audio']))
      notice.state({ hears: true, sees: null })
      api.sendRoomNotice.mockResolvedValue({ taken: false, notices: 'sound', noticesAskInMs: 86_400_000 })
      notice.tell('sound')
      await pass(0)
      expect(sent()).toHaveLength(1)
      expect(sign(publisher)).toBe('No more alerts for now. There were too many. Mic is on.')
      expect(told('notices')).toBe('full')
      await pass(60 * 60_000)
      expect(sign(publisher)).toMatch('Alerts are on for sound.')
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

  describe('goes by what phones choose meanwhile', () => {
    const DAY = 86_400_000
    const answers = (answer: object) => { api.getNoticeChoice.mockResolvedValue(answer) }
    /** A family with alerts, of which no phone has chosen any. */
    const listed = (answer: object = { noticesAskInMs: DAY }) =>
      api.getMediaToken.mockResolvedValue({ token: 'jwt', wsUrl: 'wss://test', nursery: { id: 'm', displayName: 'Maya' }, idle: true, ...answer })
    const says = (notices: string) => room().emit('news', JSON.stringify({ displayName: 'Maya', notices }))

    it('asks and says nothing where the family has no alerts', async () => {
      await nursery()
      await pass(UNSEEN_MS + 2 * TICK_MS)
      expect(told('notices')).toBeUndefined()
      expect(Service.last.said.at(-1)).toEqual({ type: 'sleep' })
      await pass(2 * DAY)
      expect(api.getNoticeChoice).not.toHaveBeenCalled()
    })

    it('without leaving the room, also while a phone watches', async () => {
      listed()
      const { publisher } = await nursery()
      room().remoteParticipants.set('phone:video', {})
      room().emit('join')
      await vi.waitFor(() => expect(running()).toEqual(['audio', 'video']))
      answers({ notices: 'sound', noticesAskInMs: DAY })
      says('one')
      says('one')
      await pass(1_000)
      expect(api.getNoticeChoice).toHaveBeenCalledTimes(1)
      expect(publisher.noticesHere.value).toMatchObject({ choice: 'sound', microphone: true })
      expect(microphone).toHaveBeenCalledTimes(1)
      answers({ noticesAskInMs: DAY })
      says('two')
      await pass(1_000)
      expect(publisher.noticesHere.value).toMatchObject({ choice: 'off', microphone: false })
      expect(liveKit.FakeRoom.all).toHaveLength(1)
      room().remoteParticipants.clear()
      room().emit('leave', {}, 1)
      await pass(5_000)
      expect(running()).toEqual([])
    })

    it('reads what the room says when it joins, once', async () => {
      listed()
      liveKit.FakeRoom.news = JSON.stringify({ displayName: 'Maya', identify: 'old', notices: 'one' })
      answers({ notices: 'sound', noticesAskInMs: DAY })
      const { publisher } = await nursery()
      await vi.waitFor(() => expect(running()).toEqual(['audio']))
      listed({ notices: 'sound', noticesAskInMs: DAY })
      void publisher.connect()
      await pass(1_000)
      expect(api.getNoticeChoice).toHaveBeenCalledTimes(1)
    })

    it('starts over with copies where alerts came after it joined', async () => {
      await nursery()
      listed({ notices: 'sound', noticesAskInMs: DAY })
      answers({ notices: 'sound', noticesAskInMs: DAY })
      says('one')
      await pass(1_000)
      await vi.waitFor(() => expect(running()).toEqual(['audio']))
      expect(liveKit.FakeRoom.all).toHaveLength(2)
    })

    it('starts over only once nobody watches, and not for a phone that is straight back', async () => {
      const { publisher } = await nursery()
      const join = () => { room().remoteParticipants.set('phone:video', {}); room().emit('join') }
      const leave = () => { room().remoteParticipants.clear(); room().emit('leave', {}, 1) }
      join()
      await pass(1_000)
      listed({ notices: 'sound', noticesAskInMs: DAY })
      answers({ notices: 'sound', noticesAskInMs: DAY })
      says('one')
      await pass(5 * 60_000)
      leave()
      await pass(3_000)
      join()
      await pass(60_000)
      expect(liveKit.FakeRoom.all).toHaveLength(1)
      expect(publisher.state.value).toBe('connected')
      leave()
      await pass(11_000)
      expect(liveKit.FakeRoom.all).toHaveLength(2)
      await vi.waitFor(() => expect(running()).toEqual(['audio']))
    })

    it('doesn’t start over for what was chosen and taken back while somebody watched', async () => {
      await nursery()
      room().remoteParticipants.set('phone:video', {})
      room().emit('join')
      answers({ notices: 'sound', noticesAskInMs: DAY })
      says('one')
      await pass(1_000)
      answers({ noticesAskInMs: DAY })
      says('two')
      await pass(1_000)
      room().remoteParticipants.clear()
      room().emit('leave', {}, 1)
      await pass(60_000)
      expect(liveKit.FakeRoom.all).toHaveLength(1)
    })

    it('stops listening at once when it joins another family, whatever our server says and however late', async () => {
      listed({ notices: 'sound', noticesAskInMs: DAY })
      const { publisher } = await nursery()
      await vi.waitFor(() => expect(running()).toEqual(['audio']))
      let answerLate = (_: object): void => undefined
      api.getNoticeChoice.mockImplementation(() => new Promise(resolve => { answerLate = resolve }))
      says('one')
      let alertLate = (_: object): void => undefined
      api.sendRoomNotice.mockReset().mockImplementation(() => new Promise(resolve => { alertLate = resolve }))
      notice.tell('sound')
      await pass(0)
      api.getMediaToken.mockImplementation(() => new Promise(() => undefined))
      stored.value = { ...NURSERY, monitorId: 'other', householdId: 'others' }
      expect(publisher.noticesHere.value).toMatchObject({ choice: 'off', microphone: false })
      await pass(0)
      expect(running()).toEqual([])
      answerLate({ notices: 'sound', noticesAskInMs: DAY })
      alertLate({ taken: false, notices: 'sound', noticesAskInMs: DAY })
      await pass(1_000)
      expect(publisher.noticesHere.value).toMatchObject({ choice: 'off', full: false })
      expect(running()).toEqual([])
    })

    it.each<[string, (pad: Awaited<ReturnType<typeof nursery>>) => void]>([
      ['its access is refused', ({ publisher }) => { api.getMediaToken.mockRejectedValue(new MonitorApiError(401, 'no')); void publisher.connect() }],
      ['its setup is cleared', () => { stored.value = null }],
      ['it is a phone', () => { stored.value = { ...NURSERY, role: 'viewer' } }]
    ])('asks no more once %s', async (_what, ends) => {
      listed({ notices: 'sound', noticesAskInMs: 60 * 60_000 })
      const pad = await nursery()
      await vi.waitFor(() => expect(running()).toEqual(['audio']))
      ends(pad)
      await pass(DAY)
      expect(api.getNoticeChoice).not.toHaveBeenCalled()
      expect(running()).toEqual([])
    })

    it('stops when our server has been silent for too long, says why, and is on again once it answers', async () => {
      listed({ notices: 'sound', noticesAskInMs: 60 * 60_000, noticesEndInMs: 60 * 60_000 })
      const { publisher } = await nursery()
      await vi.waitFor(() => expect(running()).toEqual(['audio']))
      api.getNoticeChoice.mockRejectedValue(new Error('offline'))
      await pass(2 * 60 * 60_000 - 60_000)
      expect(running()).toEqual(['audio'])
      await pass(70_000)
      expect(running()).toEqual([])
      expect(sign(publisher)).toBe('Alerts stopped. This iPad couldn’t reach RiseLight.')
      expect(Service.last.said.at(-1)).toEqual({ type: 'sleep', capture: 'ready|stopped' })
      answers({ notices: 'sound', noticesAskInMs: DAY })
      await pass(60 * 60_000)
      expect(running()).toEqual(['audio'])
      expect(sign(publisher)).toMatch('Alerts are starting up.')
    })

    it('goes off when somebody’s access ends, out of LiveKit too, and then asks once a day', async () => {
      listed({ notices: 'sound', noticesAskInMs: 60 * 60_000 })
      const { publisher } = await sleeping()
      expect(running()).toEqual(['audio'])
      await pass(60 * 60_000 - UNSEEN_MS - 30_000)
      expect(api.getNoticeChoice).not.toHaveBeenCalled()
      await pass(40_000)
      expect(running()).toEqual([])
      expect(publisher.state.value).toBe('asleep')
      await pass(DAY - 60_000)
      expect(api.getNoticeChoice).toHaveBeenCalledTimes(1)
      await pass(2 * 60_000)
      expect(api.getNoticeChoice).toHaveBeenCalledTimes(2)
    })

    it('keeps what it had when our server can’t say, and asks again after 1 minute, 10 minutes and then every hour', async () => {
      chosen('sound')
      const { publisher } = await nursery()
      await vi.waitFor(() => expect(running()).toEqual(['audio']))
      const from = Date.now()
      const asked: number[] = []
      api.getNoticeChoice.mockImplementation(async () => { asked.push(Math.round((Date.now() - from) / 60_000)); if (asked.length === 2) throw new Error('offline'); return { noticesUnknown: true } })
      listed({ noticesUnknown: true })
      void publisher.connect()
      await pass(4 * 60 * 60_000)
      expect(running()).toEqual(['audio'])
      expect(asked).toEqual([1, 11, 71, 131, 191])
      answers({ noticesAskInMs: DAY })
      await pass(61 * 60_000)
      expect(running()).toEqual([])
    })

    it('goes off at once when our server no longer knows it', async () => {
      listed({ notices: 'sound', noticesAskInMs: DAY })
      await nursery()
      await vi.waitFor(() => expect(running()).toEqual(['audio']))
      api.getNoticeChoice.mockRejectedValue(new MonitorApiError(401, 'no'))
      says('one')
      await pass(0)
      expect(running()).toEqual([])
    })

    it('goes off with the answer to an alert that nobody wants any more', async () => {
      listed({ notices: 'sound', noticesAskInMs: DAY })
      await nursery()
      await vi.waitFor(() => expect(running()).toEqual(['audio']))
      api.sendRoomNotice.mockReset().mockResolvedValue({ taken: true, noticesAskInMs: DAY })
      notice.tell('sound')
      await pass(0)
      expect(running()).toEqual([])
    })

    it('asks no more once Monitor is switched off', async () => {
      listed({ notices: 'sound', noticesAskInMs: 60_000 })
      const { settings } = await nursery()
      settings.value.monitorEnabled = false
      await pass(DAY)
      expect(api.getNoticeChoice).not.toHaveBeenCalled()
    })

    it('tells phones that it is off on the iPad, in LiveKit and out of it, whatever they chose', async () => {
      for (const answer of [{ noticesAskInMs: DAY }, { notices: 'sound', noticesAskInMs: DAY }]) {
        listed(answer)
        const { publisher, settings } = await nursery()
        expect(told('notices')).toBe('--')
        publisher.turnNotices(false)
        await pass(0)
        expect(told('notices')).toBe('off')
        await pass(UNSEEN_MS + 2 * TICK_MS)
        expect(publisher.state.value).toBe('asleep')
        expect(Service.last.said.at(-1)).toEqual({ type: 'sleep', capture: 'ready|off' })
        publisher.turnNotices(true)
        await pass(2 * TICK_MS)
        expect(Service.last.said.at(-1)).toEqual({ type: 'sleep', capture: 'ready|--' })
        settings.value.monitorEnabled = false
        await pass(1_000)
      }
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

  it('stops listening for alerts when the family is no longer approved, whatever still comes in, and starts again when it is', async () => {
    vi.stubGlobal('RTCPeerConnection', class { static generateCertificate = async () => ({}) })
    const DAY = 86_400_000
    const withAlerts = { token: 'jwt', wsUrl: 'wss://test', nursery: { id: 'm', displayName: 'Maya' }, direct: true, idle: true, notices: 'sound', noticesAskInMs: DAY }
    api.getMediaToken.mockResolvedValue(withAlerts)
    api.getConnectionTicket.mockResolvedValue({ enabled: true, url: 'wss://service.test', ticket: 't', pass: 'p', devices: ['phone'] })
    const { light, publisher } = await nursery()
    await vi.waitFor(() => expect(running()).toEqual(['audio']))
    let answerLate = (_: object): void => undefined
    api.getNoticeChoice.mockReset().mockImplementation(() => new Promise(resolve => { answerLate = resolve }))
    room().emit('news', JSON.stringify({ displayName: 'Maya', notices: 'one' }))
    api.getMediaToken.mockResolvedValue({ homeOnly: true, role: 'monitor', purpose: 'video', nursery: { id: 'm', displayName: 'Maya' }, nurseryCount: 1, direct: true })
    const before = room()
    before.state = 'disconnected'
    before.emit('disconnected', 5)
    await pass(20_000)
    answerLate({ notices: 'sound', noticesAskInMs: DAY })
    await pass(2 * DAY)
    expect(publisher.noticesHere.value).toMatchObject({ choice: 'off', microphone: false })
    expect(running()).toEqual([])
    expect(light()).toBe('Ready')
    expect(api.getNoticeChoice).toHaveBeenCalledTimes(1)
    // Its line says nothing of alerts either.
    expect(Service.last.said.filter(({ type }) => type === 'sleep').at(-1)).toEqual({ type: 'sleep' })

    api.getMediaToken.mockResolvedValue(withAlerts)
    Service.last.tell({ type: 'wake', wakeId: 'w' })
    await pass(1_000)
    await vi.waitFor(() => expect(running()).toEqual(['audio']))
    expect(publisher.noticesHere.value).toMatchObject({ choice: 'sound', microphone: true })
  }, 60_000)
})

describe('an iPad whose family has no LiveKit', () => {
  const homeOnly = { homeOnly: true, role: 'monitor', purpose: 'video', nursery: { id: 'm', displayName: 'Maya' }, nurseryCount: 1, direct: true }
  const atHome = async () => {
    vi.stubGlobal('RTCPeerConnection', class { static generateCertificate = async () => ({}) })
    api.getMediaToken.mockResolvedValue(homeOnly)
    api.getConnectionTicket.mockResolvedValue({ enabled: true, url: 'wss://service.test', ticket: 't', pass: 'p', devices: ['phone'] })
    let publisher!: ReturnType<typeof useMonitorPublisher>
    const settings = ref({ monitorEnabled: true })
    mount(defineComponent({ setup() { publisher = useMonitorPublisher(settings as never); return () => null } }))
    await pass(1_000)
    const light = () => nurseryStatus({
      setUp: true, phones: 1, connection: publisher.state.value, viewerCount: publisher.viewerCount.value, publishing: publisher.publishing.value,
      capture: publisher.capture.value, asking: publisher.asking.value, failed: publisher.failed.value, error: publisher.error.value,
      notice: noticeSign(publisher.noticesHere.value, true), noticeTrouble: noticeTrouble(publisher.noticesHere.value)
    }).title
    return { publisher, settings, light }
  }

  it('is ready over its line alone, all night, and never opens LiveKit, the camera or the microphone', async () => {
    const { light, publisher } = await atHome()
    expect(light()).toBe('Ready')
    expect(said().filter(type => type !== 'direct')).toEqual(['sleep'])
    await pass(10 * 60 * 60_000)
    expect(light()).toBe('Ready')
    expect(publisher.error.value).toBeNull()
    expect(liveKit.FakeRoom.all).toHaveLength(0)
    expect(liveKit.module.createLocalVideoTrack).not.toHaveBeenCalled()
    expect(api.getMediaToken).toHaveBeenCalledTimes(1)
    expect(api.checkConnection).not.toHaveBeenCalled()
  }, 60_000)

  it('streams to a phone and is ready again after, without our server', async () => {
    const { light, publisher } = await atHome()
    const mediaStreamTrack = { readyState: 'live', muted: false, enabled: true, stop: vi.fn(), clone: () => mediaStreamTrack, addEventListener: vi.fn(), removeEventListener: vi.fn() }
    vi.mocked(liveKit.module.createLocalVideoTrack).mockClear().mockResolvedValueOnce({ ...liveKit.track('video'), mediaStreamTrack } as never)
    direct.phones(['phone'], true, true)
    void direct.open('video', () => undefined)
    await pass(1_000)
    expect(publisher.viewerCount.value).toBe(1)
    expect(liveKit.module.createLocalVideoTrack).toHaveBeenCalledTimes(1)
    direct.phones([], true, false)
    await pass(60_000)
    expect(light()).toBe('Ready')
    expect(liveKit.FakeRoom.all).toHaveLength(0)
    expect(api.getMediaToken).toHaveBeenCalledTimes(1)
  })

  it('is found again after a lost line, and says so only if that takes long', async () => {
    const { light, publisher } = await atHome()
    Service.last.crash()
    await pass(5_000)
    expect(Service.all.length).toBeGreaterThan(1)
    expect(said().filter(type => type !== 'direct')).toEqual(['sleep', 'sleep'])
    expect(light()).toBe('Ready')
    api.getConnectionTicket.mockRejectedValue(new Error('no internet'))
    Service.last.crash()
    await pass(12_000)
    expect(publisher.state.value).toBe('reconnecting')
    api.getConnectionTicket.mockResolvedValue({ enabled: true, url: 'wss://service.test', ticket: 't', pass: 'p', devices: ['phone'] })
    await pass(2 * 60_000)
    expect(light()).toBe('Ready')
  })

  it('goes into LiveKit once the family is approved, when it is called', async () => {
    const { publisher } = await atHome()
    await pass(2 * 60_000)
    api.getMediaToken.mockResolvedValue({ token: 'jwt', wsUrl: 'wss://test', nursery: { id: 'm', displayName: 'Maya' }, direct: true, idle: true })
    Service.last.tell({ type: 'wake', wakeId: 'w' })
    await pass(1_000)
    expect(liveKit.FakeRoom.all).toHaveLength(1)
    expect(publisher.state.value).toBe('connected')
  })

  it('asks a little later when it is called right after it was told otherwise', async () => {
    const { publisher } = await atHome()
    api.getMediaToken.mockResolvedValue({ token: 'jwt', wsUrl: 'wss://test', nursery: { id: 'm', displayName: 'Maya' } })
    Service.last.tell({ type: 'wake', wakeId: 'w' })
    await pass(10_000)
    expect(api.getMediaToken).toHaveBeenCalledTimes(1)
    await pass(51_000)
    expect(api.getMediaToken).toHaveBeenCalledTimes(2)
    expect(publisher.state.value).toBe('connected')
  })

  it('has no line while there is no place for new families, and opens it as soon as it approved a phone', async () => {
    vi.stubGlobal('RTCPeerConnection', class { static generateCertificate = async () => ({}) })
    const lines = Service.all.length
    api.getMediaToken.mockResolvedValue({ ...homeOnly, waitsForPhone: true })
    api.getConnectionTicket.mockResolvedValue({ enabled: true, url: 'wss://service.test', ticket: 't', pass: 'p', devices: ['phone'] })
    let publisher!: ReturnType<typeof useMonitorPublisher>
    mount(defineComponent({ setup() { publisher = useMonitorPublisher(ref({ monitorEnabled: true }) as never); return () => null } }))
    await pass(24 * 60 * 60_000)
    expect(publisher.state.value).toBe('asleep')
    expect(Service.all).toHaveLength(lines)
    expect(api.getMediaToken).toHaveBeenCalledTimes(1)
    expect(api.getConnectionTicket).not.toHaveBeenCalled()
    api.getMediaToken.mockResolvedValue(homeOnly)
    api.getFamilyDevices.mockResolvedValue({ devices: [{ id: 'phone', role: 'owner', revokedAt: null }], pending: [] })
    await useMonitorFamily().decide('request', 'approve')
    await pass(1_000)
    expect(Service.all.length).toBeGreaterThan(lines)
    expect(publisher.state.value).toBe('asleep')
  }, 60_000)

  it('goes on as it is when it is called and our server doesn’t answer', async () => {
    const { light, publisher } = await atHome()
    await pass(2 * 60_000)
    api.getMediaToken.mockRejectedValue(new Error('down'))
    Service.last.tell({ type: 'wake', wakeId: 'w' })
    await pass(60_000)
    expect(light()).toBe('Ready')
    expect(publisher.error.value).toBeNull()
  })

  it('leaves LiveKit when the family is no longer approved', async () => {
    vi.stubGlobal('RTCPeerConnection', class { static generateCertificate = async () => ({}) })
    const { light } = await nursery()
    api.getMediaToken.mockResolvedValue(homeOnly)
    // Its room was closed for it.
    const before = room()
    before.state = 'disconnected'
    before.emit('disconnected', 5)
    await pass(20_000)
    expect(liveKit.FakeRoom.all).toHaveLength(1)
    expect(light()).toBe('Ready')
  })

  it('says so when its browser can’t stream directly, rather than read Ready', async () => {
    vi.stubGlobal('RTCPeerConnection', undefined)
    api.getMediaToken.mockResolvedValue(homeOnly)
    let publisher!: ReturnType<typeof useMonitorPublisher>
    mount(defineComponent({ setup() { publisher = useMonitorPublisher(ref({ monitorEnabled: true }) as never); return () => null } }))
    await pass(1_000)
    expect(publisher.state.value).toBe('error')
    expect(publisher.error.value).toMatch(/home Wi-Fi/)
  })

  it('stops when monitoring is switched off', async () => {
    const { settings, publisher } = await atHome()
    settings.value.monitorEnabled = false
    await pass(1_000)
    expect(publisher.state.value).toBe('disabled')
    await pass(30 * 60_000)
    expect(publisher.state.value).toBe('disabled')
  })
})
