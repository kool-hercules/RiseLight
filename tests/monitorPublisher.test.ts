// @vitest-environment happy-dom
import { enableAutoUnmount, mount } from '@vue/test-utils'
import { defineComponent, ref } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const modes = vi.hoisted(() => [] as string[])
vi.mock('../utils/nativeMonitorAudio', () => ({
  setNativeAudioMode: vi.fn(async (mode: string) => {
    // A bridge call resolves on a later tick; the order the switches land in matters.
    await Promise.resolve()
    modes.push(mode)
  })
}))

const liveKit = vi.hoisted(() => {
  const created = { video: 0, audio: 0 }
  const track = (kind: string) => {
    const listeners = new Map<string, () => void>()
    return {
      kind,
      stop: vi.fn(),
      mediaStreamTrack: { muted: false },
      attach: vi.fn(),
      detach: vi.fn(),
      restartTrack: vi.fn(async () => undefined),
      on: vi.fn((event: string, listener: () => void) => { listeners.set(event, listener) }),
      end: () => listeners.get('ended')?.(),
      // LiveKit reopened the device, whoever stopped it before.
      reopened: () => listeners.get('restarted')?.()
    }
  }
  // Opening a camera or microphone takes a while (permission, hardware). Tests
  // hold the devices closed with `gate` to line concurrent work up exactly.
  const gate = { open: Promise.resolve(), release: () => {} }
  // Joining the room takes a while too; `roomGate` holds it the same way.
  const roomGate = { open: Promise.resolve(), release: () => {} }
  const later = async <T>(value: T) => {
    await gate.open
    return value
  }
  class FakeRoom {
    static last: FakeRoom | null = null
    state = 'disconnected'
    handlers = new Map<string, ((...args: unknown[]) => void)[]>()
    remoteParticipants = new Map<string, object>()
    trackPublications = new Map<object, { track: object }>()
    unpublishedWhile: string[] = []
    localParticipant = {
      trackPublications: this.trackPublications,
      publishTrack: vi.fn(async (published: object) => { this.trackPublications.set(published, { track: published }) }),
      unpublishTrack: vi.fn(async (published: object) => {
        this.unpublishedWhile.push(this.state)
        this.trackPublications.delete(published)
      }),
      publishData: vi.fn(async (_data: Uint8Array, _options: unknown) => undefined),
      setAttributes: vi.fn(async (_attributes: Record<string, string>) => undefined)
    }
    engine = { pcManager: { close: vi.fn(async () => undefined) } }
    connect = vi.fn(async () => {
      try { await roomGate.open } catch (cause) {
        // As LiveKit does: a new engine, with the old one's connection left open.
        this.engine = { pcManager: { close: vi.fn(async () => undefined) } }
        throw cause
      }
      this.state = 'connected'
    })
    disconnect = vi.fn()
    constructor() { FakeRoom.last = this }
    on(event: string, handler: (...args: unknown[]) => void) {
      this.handlers.set(event, [...(this.handlers.get(event) ?? []), handler])
      return this
    }
    emit(event: string, ...args: unknown[]) { for (const handler of this.handlers.get(event) ?? []) handler(...args) }
  }
  return {
    gate,
    roomGate,
    created,
    FakeRoom,
    module: {
      Room: FakeRoom,
      RoomEvent: { ParticipantConnected: 'join', ParticipantDisconnected: 'leave', Reconnecting: 'reconnecting', Reconnected: 'reconnected', Disconnected: 'disconnected', RoomMetadataChanged: 'metadata', LocalTrackUnpublished: 'unpublished', ConnectionStateChanged: 'state', DataReceived: 'data' },
      DisconnectReason: { CLIENT_INITIATED: 1 },
      Track: { Source: { Camera: 'camera', Microphone: 'microphone' } },
      TrackEvent: { Ended: 'ended', Restarted: 'restarted' },
      VideoPresets: { h720: { resolution: {} } },
      createLocalVideoTrack: vi.fn(() => { created.video++; return later(track('video')) }),
      createLocalAudioTrack: vi.fn(() => { created.audio++; return later(track('audio')) })
    }
  }
})
vi.mock('livekit-client', () => liveKit.module)

const nursery = { deviceId: 'nursery', secret: 's', role: 'monitor', monitorId: 'm', householdId: 'h', displayName: 'Nursery' }
// The latest mount's own.
let startsWith: typeof nursery | null = nursery
let credential = ref<typeof nursery | null>(nursery)
vi.mock('../composables/useMonitorCredential', () => ({
  useMonitorCredential: () => {
    credential = ref(startsWith)
    return { credential, load: async () => undefined }
  }
}))
let devices: Record<'cameraId' | 'microphoneId', { value: string | null }>
vi.mock('../composables/useMonitorDevices', () => ({
  useMonitorDevices: () => (devices = { cameraId: ref(null), microphoneId: ref(null) }) && ({ ...devices, cameras: ref([]), refresh: vi.fn(async () => undefined), selectCamera: vi.fn() })
}))
vi.mock('../utils/monitorApi', async original => ({
  ...await original<typeof import('../utils/monitorApi')>(),
  getMediaToken: vi.fn(async () => ({ token: 'jwt', wsUrl: 'wss://test', roomName: 'room', role: 'monitor', purpose: 'video' }))
}))

import { useMonitorPublisher, WAITING_MS } from '../composables/useMonitorPublisher'
import { forgetCaptureMemoryForTests } from '../utils/capturePermission'
import { getMediaToken, MonitorApiError } from '../utils/monitorApi'
import { nurseryStatus } from '../utils/nurseryStatus'
import { CONTROL_TOPIC, encodeControl } from '../utils/roomControl/messages'
import type { PhoneLine } from '../utils/roomControl/nursery'

// A publisher left mounted would go on retrying during the next test.
enableAutoUnmount(afterEach)

const phone = '7837fa47-f652-44dd-8347-9b94a192692a'
const settle = () => vi.waitFor(() => expect(liveKit.created.video + liveKit.created.audio).toBeGreaterThan(0))
const idle = () => new Promise(resolve => setTimeout(resolve, 60))

const mountNursery = async () => {
  let publisher!: ReturnType<typeof useMonitorPublisher>
  const settings = ref({ monitorEnabled: true })
  const wrapper = mount(defineComponent({
    setup() {
      publisher = useMonitorPublisher(settings as never)
      return () => null
    }
  }))
  await vi.waitFor(() => expect(liveKit.FakeRoom.last?.state).toBe('connected'))
  return { publisher, room: liveKit.FakeRoom.last!, settings, wrapper }
}

/** What the light says. */
const light = (publisher: ReturnType<typeof useMonitorPublisher>): string => nurseryStatus({
  setUp: true, phones: 1, connection: publisher.state.value, viewerCount: publisher.viewerCount.value, publishing: publisher.publishing.value,
  capture: publisher.capture.value, check: publisher.captureCheck.value, asking: publisher.asking?.value, failed: publisher.failed?.value,
  cameraOnly: publisher.cameraOnly.value, cameraRefused: publisher.cameraRefused.value, error: publisher.error.value
}).title

it('tells the other tabs that this is a nursery, for as long as its page is open', async () => {
  const held = new Set<string>()
  const request = vi.fn(async (name: string, _options: unknown, run: () => Promise<void>) => { held.add(name); await run(); held.delete(name) })
  Object.defineProperty(navigator, 'locks', { configurable: true, value: { request } })
  try {
    const { wrapper } = await mountNursery()
    expect([...held]).toEqual(['riselight-nursery'])
    wrapper.unmount()
    await idle()
    expect(held.size).toBe(0)
  } finally {
    Reflect.deleteProperty(navigator, 'locks')
  }
})

describe('camera permission on the nursery', () => {
  const refusal = Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' })
  const told = (room: InstanceType<typeof liveKit.FakeRoom>) =>
    room.localParticipant.publishData.mock.calls.map(([data]) => JSON.parse(new TextDecoder().decode(data)).capture)
  const busy = Object.assign(new Error('In use'), { name: 'NotReadableError' })
  const says = (state: string) => vi.spyOn(navigator.permissions, 'query').mockResolvedValue({ state } as PermissionStatus)
  const browser = (safari: boolean) => vi.spyOn(navigator, 'userAgent', 'get')
    .mockReturnValue(`AppleWebKit/605.1.15 (KHTML, like Gecko) ${safari ? 'Version/26.0' : 'Chrome/143.0.0.0'} Safari/604.1`)
  beforeEach(() => {
    vi.clearAllMocks()
    says('prompt')
    browser(true)
    localStorage.clear()
    forgetCaptureMemoryForTests()
    liveKit.FakeRoom.last = null
    liveKit.gate.open = Promise.resolve()
    liveKit.roomGate.open = Promise.resolve()
  })

  it('keeps a refusal while the browser still says granted, until the camera has opened', async () => {
    browser(false)
    says('granted')
    const { publisher } = await mountNursery()
    await vi.waitFor(() => expect(light(publisher)).toBe('Ready'))
    liveKit.module.createLocalVideoTrack.mockRejectedValueOnce(refusal)
    await publisher.allowCapture()
    document.dispatchEvent(new Event('visibilitychange'))
    await idle()
    expect(light(publisher)).toBe('Camera blocked')
    await publisher.allowCapture()
    await vi.waitFor(() => expect(light(publisher)).toBe('Ready'))
  })

  it.each(['a parent', 'the setup check', 'the preview'])('makes Safari wait after a capture where only the camera opened, for %s', async who => {
    browser(true)
    says('prompt')
    const { publisher, room } = await mountNursery()
    // Allowed now, and from here on Safari says so whether or not it will last.
    says('granted')
    liveKit.module.createLocalAudioTrack.mockRejectedValueOnce(busy)
    if (who === 'a parent') {
      room.remoteParticipants.set(phone, {})
      room.emit('join')
      await vi.waitFor(() => expect(publisher.failed.value).toBe(true))
      room.remoteParticipants.clear()
      room.emit('leave')
    } else if (who === 'the setup check') {
      await publisher.allowCapture()
    } else {
      await publisher.previewCamera(document.createElement('video'))
    }
    document.dispatchEvent(new Event('visibilitychange'))
    await idle()
    expect(publisher.capture.value).toBe('unsure')
    await publisher.allowCapture()
    await idle()
    expect(light(publisher)).toBe('Checking the camera permission')
  })

  it.each([
    ['camera', 'cameraId', 'createLocalVideoTrack', 'Camera failed', 'camera'],
    ['microphone', 'microphoneId', 'createLocalAudioTrack', 'Camera or microphone failed', 'failed']
  ] as const)('stops saying Streaming when changing the %s fails, and recovers with another', async (_kind, choice, create, title, reason) => {
    const { publisher, room } = await mountNursery()
    const make = liveKit.module[create].getMockImplementation()!
    let track!: { restartTrack: ReturnType<typeof vi.fn> }
    liveKit.module[create].mockImplementationOnce(async () => (track = await make() as never) as never)
    room.remoteParticipants.set(phone, {})
    room.emit('join')
    await vi.waitFor(() => expect(light(publisher)).toBe('Streaming'))
    track.restartTrack.mockRejectedValueOnce(busy)
    // It is tried again by itself, and stays broken.
    liveKit.module[create].mockImplementation(() => Promise.reject(busy))
    devices[choice].value = 'broken'
    await vi.waitFor(() => expect(light(publisher)).toBe(title))
    expect(publisher.publishing.value).toBe(false)
    expect(room.localParticipant.unpublishTrack).toHaveBeenCalledExactlyOnceWith(track)
    await vi.waitFor(() => expect(told(room)).toContain(reason), { timeout: WAITING_MS + 1000 })
    liveKit.module[create].mockImplementation(make as never)
    devices[choice].value = 'working'
    await vi.waitFor(() => expect(light(publisher)).toBe('Streaming'))
    expect(publisher.error.value).toBeNull()
  })

  it('says Streaming again after changing the camera works, and not before', async () => {
    const { publisher, room } = await mountNursery()
    const make = liveKit.module.createLocalVideoTrack.getMockImplementation()!
    let track!: { restartTrack: ReturnType<typeof vi.fn> }
    liveKit.module.createLocalVideoTrack.mockImplementationOnce(async () => (track = await make() as never) as never)
    room.remoteParticipants.set(phone, {})
    room.emit('join')
    await vi.waitFor(() => expect(light(publisher)).toBe('Streaming'))
    let finish!: () => void
    track.restartTrack.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve }))
    devices.cameraId.value = 'other'
    await vi.waitFor(() => expect(track.restartTrack).toHaveBeenCalled())
    expect(light(publisher)).not.toBe('Streaming')
    finish()
    await vi.waitFor(() => expect(light(publisher)).toBe('Streaming'))
    expect(room.localParticipant.publishTrack).toHaveBeenCalledTimes(2)
  })

  it('does not say Tap Allow while a camera that is allowed is only slow', async () => {
    browser(false)
    says('granted')
    const { publisher, room } = await mountNursery()
    liveKit.gate.open = new Promise(resolve => { liveKit.gate.release = () => resolve() })
    vi.useFakeTimers()
    try {
      room.remoteParticipants.set(phone, {})
      room.emit('join')
      await vi.advanceTimersByTimeAsync(5_000)
      expect(light(publisher)).toBe('Starting camera…')
      liveKit.gate.release()
      await vi.advanceTimersByTimeAsync(100)
      expect(light(publisher)).toBe('Streaming')
    } finally {
      vi.useRealTimers()
    }
  })

  it('tells a waiting phone that the camera was refused, and starts it once allowed', async () => {
    const { publisher, room } = await mountNursery()
    liveKit.module.createLocalVideoTrack.mockRejectedValueOnce(refusal)
    vi.useFakeTimers()
    try {
      room.remoteParticipants.set(phone, {})
      room.emit('join')
      await vi.advanceTimersByTimeAsync(WAITING_MS + 100)
      expect(publisher.capture.value).toBe('blocked')
      expect(told(room)).toContain('camera-blocked')
      await publisher.allowCapture()
      await vi.advanceTimersByTimeAsync(100)
      expect(publisher.publishing.value).toBe(true)
      expect(publisher.capture.value).not.toBe('blocked')
      room.localParticipant.publishData.mockClear()
      await vi.advanceTimersByTimeAsync(WAITING_MS * 3)
      expect(told(room).filter(report => report !== 'ready')).toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })

  it('tells a waiting phone that the microphone is busy, and when it works again', async () => {
    const { publisher, room } = await mountNursery()
    const works = liveKit.module.createLocalAudioTrack.getMockImplementation()!
    liveKit.module.createLocalAudioTrack.mockImplementation(() => Promise.reject(busy))
    vi.useFakeTimers()
    try {
      room.remoteParticipants.set(phone, {})
      room.emit('join')
      await vi.advanceTimersByTimeAsync(WAITING_MS + 100)
      expect(publisher.failed.value).toBe(true)
      expect(told(room)).toContain('failed')
      liveKit.module.createLocalAudioTrack.mockImplementation(works)
      await publisher.allowCapture()
      await vi.advanceTimersByTimeAsync(100)
      expect(publisher.failed.value).toBe(false)
      expect(told(room).at(-1)).toBe('ready')
    } finally {
      vi.useRealTimers()
    }
  })

  describe('a request nobody answers in time', () => {
    const held = (create: 'createLocalVideoTrack' | 'createLocalAudioTrack' = 'createLocalVideoTrack') => {
      let settle!: { allow: () => void; refuse: () => void }
      const make = liveKit.module[create].getMockImplementation()!
      const late = { track: null as { stop: ReturnType<typeof vi.fn> } | null }
      liveKit.module[create].mockImplementationOnce(() => new Promise((resolve, reject) => {
        settle = { allow: () => { void make().then(track => { late.track = track; resolve(track) }) }, refuse: () => reject(refusal) }
      }) as never)
      return { late, allow: () => settle.allow(), refuse: () => settle.refuse() }
    }
    const watch = async (safari: boolean, state: string) => {
      browser(safari)
      says(state)
      const mounted = await mountNursery()
      await idle()
      vi.useFakeTimers()
      return mounted
    }
    const join = (room: InstanceType<typeof liveKit.FakeRoom>) => { room.remoteParticipants.set(phone, {}); room.emit('join') }
    const leave = (room: InstanceType<typeof liveKit.FakeRoom>) => { room.remoteParticipants.clear(); room.emit('leave') }
    const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms)
    const opens = liveKit.module.createLocalVideoTrack.getMockImplementation()!
    afterEach(() => {
      vi.useRealTimers()
      liveKit.module.createLocalVideoTrack.mockReset().mockImplementation(opens)
    })

    it.each([['ask', true, 'prompt'], ['unsure', true, 'granted'], ['ready', false, 'granted']] as const)(
      'needs permission, and is never broken, before and after the time limit (%s)', async (known, safari, state) => {
        const { publisher, room } = await watch(safari, state)
        expect(publisher.capture.value).toBe(known)
        held()
        // Where the permission lasts it asks again by itself: that one hangs too.
        if (known === 'ready') for (let again = 0; again < 9; again++) held()
        join(room)
        for (let second = 1; second <= 40; second++) {
          await pass(1_000)
          expect(publisher.failed.value, `${second} s`).toBe(false)
          if (second >= 9) expect(light(publisher), `${second} s`).toBe('Tap Allow')
        }
        liveKit.module.createLocalVideoTrack.mockReset().mockImplementation(opens)
        expect(new Set(told(room))).toEqual(new Set(['ask']))
        expect(room.localParticipant.setAttributes).toHaveBeenLastCalledWith({ capture: 'ask' })
        // Still on the screen once nobody watches.
        leave(room)
        await pass(11_000)
        expect(light(publisher)).toBe('Tap Allow')
        expect(publisher.error.value).toBeNull()
      })

    it('is recorded as refused, even with nobody watching any more', async () => {
      const { publisher, room } = await watch(false, 'prompt')
      const prompt = held()
      join(room)
      await pass(11_000)
      leave(room)
      await pass(100)
      prompt.refuse()
      await pass(61_000)
      expect(light(publisher)).toBe('Camera blocked')
      expect(publisher.asking.value).toBe(false)
    })

    it('is recorded as opened and closed when it is allowed late, with nobody watching', async () => {
      const { publisher, room } = await watch(true, 'prompt')
      const prompt = held()
      join(room)
      await pass(11_000)
      leave(room)
      await pass(100)
      prompt.allow()
      await pass(100)
      expect(prompt.late.track?.stop).toHaveBeenCalled()
      expect(JSON.parse(localStorage.getItem('riselight-capture-v1')!)).toMatchObject({ allowed: true, open: false, closedAt: expect.any(Number) })
      expect(publisher.asking.value).toBe(false)
      // Nobody watches, so neither is opened again.
      expect(liveKit.module.createLocalVideoTrack).toHaveBeenCalledTimes(1)
      expect(liveKit.module.createLocalAudioTrack).toHaveBeenCalledTimes(1)
    })

    it('still gets to the camera when somebody is slow to allow the microphone in the setup check', async () => {
      const { publisher } = await watch(true, 'prompt')
      const prompt = held('createLocalAudioTrack')
      void publisher.allowCapture()
      await pass(20_000)
      expect(light(publisher)).toBe('Tap Allow')
      expect(liveKit.module.createLocalVideoTrack).not.toHaveBeenCalled()
      prompt.allow()
      await pass(500)
      expect(liveKit.module.createLocalVideoTrack).toHaveBeenCalledTimes(1)
      expect(publisher.asking.value).toBe(false)
      expect(publisher.error.value).toBeNull()
    })

    describe('from a camera that always takes longer than the limit, after Allow is tapped', () => {
      const slow = () => liveKit.module.createLocalVideoTrack.mockImplementation((() =>
        new Promise(resolve => { setTimeout(() => { void opens().then(resolve) }, 11_000) })) as never)
      const opened = () => liveKit.module.createLocalVideoTrack.mock.calls.length

      it('is tried only a few times', async () => {
        const { publisher } = await watch(true, 'prompt')
        slow()
        void publisher.allowCapture()
        await pass(300_000)
        expect(opened()).toBe(3)
        // Another tap is another go.
        void publisher.allowCapture()
        await pass(1_000)
        expect(opened()).toBe(4)
        await pass(60_000)
      })

      it.each(['Monitor is switched off', 'the page is closed'])('is not tried again once %s', async how => {
        const { publisher, settings, wrapper } = await watch(true, 'prompt')
        slow()
        void publisher.allowCapture()
        await pass(5_000)
        if (how === 'the page is closed') wrapper.unmount()
        else settings.value = { monitorEnabled: false }
        await pass(120_000)
        expect(opened()).toBe(1)
        expect(liveKit.module.createLocalAudioTrack).toHaveBeenCalledTimes(1)
      })
    })

    it('is not asked again by itself while Safari says granted, which it also does when it would ask', async () => {
      const { room } = await watch(true, 'granted')
      held()
      join(room)
      await pass(120_000)
      expect(liveKit.module.createLocalVideoTrack).toHaveBeenCalledTimes(1)
    })

    it('does not outlive a later one that worked', async () => {
      const { publisher, room } = await watch(true, 'prompt')
      const prompt = held()
      join(room)
      await pass(11_000)
      await publisher.allowCapture()
      await pass(100)
      expect(light(publisher)).toBe('Streaming')
      prompt.refuse()
      await pass(100)
      expect(light(publisher)).toBe('Streaming')
    })

    it('is let go when it was a change of camera, and stopped if it opens after all', async () => {
      const { publisher, room } = await watch(true, 'prompt')
      const make = liveKit.module.createLocalVideoTrack.getMockImplementation()!
      let track!: { restartTrack: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn> }
      liveKit.module.createLocalVideoTrack.mockImplementationOnce(async () => (track = await make() as never) as never)
      join(room)
      await pass(100)
      let open!: () => void
      track.restartTrack.mockImplementationOnce(() => new Promise<void>(resolve => { open = resolve }))
      devices.cameraId.value = 'other'
      await pass(12_000)
      expect(light(publisher)).toBe('Tap Allow')
      expect(room.localParticipant.unpublishTrack).toHaveBeenCalledWith(track)
      track.stop.mockClear()
      open()
      await pass(100)
      expect(track.stop).toHaveBeenCalled()
      expect(light(publisher)).toBe('Streaming')
    })
  })

  it('does not call the camera broken when only sending failed', async () => {
    const { publisher, room } = await mountNursery()
    room.localParticipant.publishTrack.mockRejectedValueOnce(new Error('connection lost'))
    room.remoteParticipants.set(phone, {})
    room.emit('join')
    await vi.waitFor(() => expect(publisher.error.value).toBe('connection lost'))
    expect(publisher.failed.value).toBe(false)
    expect(light(publisher)).toBe('Not working')
    // The parent gives up before it is tried again.
    room.remoteParticipants.clear()
    room.emit('leave')
    await vi.waitFor(() => expect(publisher.error.value).toBeNull())
    expect(publisher.failed.value).toBe(false)
    expect(told(room)).not.toContain('failed')
  })

  it('tries again by itself after a passing refusal where the permission really lasts', async () => {
    browser(false)
    says('granted')
    const { publisher, room } = await mountNursery()
    await idle()
    liveKit.module.createLocalVideoTrack.mockRejectedValueOnce(refusal)
    vi.useFakeTimers()
    try {
      room.remoteParticipants.set(phone, {})
      room.emit('join')
      await vi.advanceTimersByTimeAsync(500)
      expect(light(publisher)).toBe('Camera blocked')
      await vi.advanceTimersByTimeAsync(2_000)
      expect(light(publisher)).toBe('Streaming')
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps the error while a parent waits, and only what is still true once the last one leaves', async () => {
    const { publisher, room } = await mountNursery()
    const works = liveKit.module.createLocalAudioTrack.getMockImplementation()!
    liveKit.module.createLocalAudioTrack.mockImplementation(() => Promise.reject(busy))
    try {
      room.remoteParticipants.set(phone, {})
      room.emit('join')
      await vi.waitFor(() => expect(publisher.state.value).toBe('error'))
      await idle()
      expect(publisher.error.value).toBe('In use')
      room.remoteParticipants.clear()
      room.emit('leave')
      await vi.waitFor(() => expect(publisher.state.value).toBe('connected'))
      expect(publisher.error.value).toBeNull()
      expect(light(publisher)).toBe('Camera or microphone failed')
    } finally {
      liveKit.module.createLocalAudioTrack.mockImplementation(works)
    }
  })

  it('is not ready after a failed check that nobody watched, until it works', async () => {
    const { publisher, room } = await mountNursery()
    liveKit.module.createLocalAudioTrack.mockRejectedValueOnce(Object.assign(new Error('In use'), { name: 'NotReadableError' }))
    await publisher.allowCapture()
    expect(publisher.failed.value).toBe(true)
    await vi.waitFor(() => expect(room.localParticipant.setAttributes).toHaveBeenLastCalledWith({ capture: 'failed' }))
    await publisher.allowCapture()
    expect(publisher.failed.value).toBe(false)
  })

  it('is not ready after the microphone was taken and the parent left', async () => {
    browser(false)
    says('granted')
    const { publisher, room } = await mountNursery()
    const microphone = vi.fn(liveKit.module.createLocalAudioTrack.getMockImplementation())
    let track!: { end: () => void }
    liveKit.module.createLocalAudioTrack.mockImplementationOnce(async () => (track = await microphone()) as never)
    room.remoteParticipants.set(phone, {})
    room.emit('join')
    await vi.waitFor(() => expect(publisher.publishing.value).toBe(true))
    liveKit.module.createLocalAudioTrack.mockRejectedValueOnce(Object.assign(new Error('In use'), { name: 'NotReadableError' }))
    track.end()
    await vi.waitFor(() => expect(publisher.publishing.value).toBe(false))
    await idle()
    room.remoteParticipants.clear()
    room.emit('leave')
    await idle()
    expect(publisher.viewerCount.value).toBe(0)
    expect(light(publisher)).toBe('Camera or microphone failed')
  })

  it('reports a track the system silenced, but not a brief mute', async () => {
    const { publisher, room } = await mountNursery()
    vi.useFakeTimers()
    try {
      let track!: { mediaStreamTrack: { muted: boolean } }
      const microphone = liveKit.module.createLocalAudioTrack.getMockImplementation()!
      liveKit.module.createLocalAudioTrack.mockImplementationOnce(async () => (track = await microphone()) as never)
      room.remoteParticipants.set(phone, {})
      room.emit('join')
      await vi.advanceTimersByTimeAsync(100)
      expect(publisher.publishing.value).toBe(true)
      track.mediaStreamTrack.muted = true
      await vi.advanceTimersByTimeAsync(WAITING_MS + 100)
      track.mediaStreamTrack.muted = false
      await vi.advanceTimersByTimeAsync(WAITING_MS * 4)
      expect(publisher.failed.value).toBe(false)
      expect(told(room)).toEqual([])

      track.mediaStreamTrack.muted = true
      await vi.advanceTimersByTimeAsync(WAITING_MS * 4)
      expect(publisher.failed.value).toBe(true)
      expect(told(room)).toContain('failed')
      track.mediaStreamTrack.muted = false
      await vi.advanceTimersByTimeAsync(WAITING_MS)
      expect(publisher.failed.value).toBe(false)
      expect(told(room).at(-1)).toBe('ready')
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not say its microphone is on while nothing from it is sent', async () => {
    const { publisher, room } = await mountNursery()
    vi.useFakeTimers()
    try {
      let bytes = 0
      let more = 40
      const microphone = liveKit.module.createLocalAudioTrack.getMockImplementation()!
      liveKit.module.createLocalAudioTrack.mockImplementation(async () => Object.assign(await microphone(), { getSenderStats: async () => ({ bytesSent: bytes += more }) }) as never)
      room.remoteParticipants.set(phone, {})
      room.emit('join')
      room.state = 'connected'
      await vi.advanceTimersByTimeAsync(WAITING_MS * 6)
      expect(light(publisher)).toContain('Streaming')
      more = 0
      await vi.advanceTimersByTimeAsync(WAITING_MS * 5)
      expect(light(publisher)).toContain('Camera or microphone failed')
      expect(publisher.cameraOnly.value).toBe(false)
      expect(told(room).at(-1)).toBe('failed')
      more = 40
      await vi.advanceTimersByTimeAsync(WAITING_MS * 2)
      expect(light(publisher)).toContain('Streaming')
      expect(told(room).at(-1)).toBe('ready')
      liveKit.module.createLocalAudioTrack.mockImplementation(microphone)
    } finally {
      vi.useRealTimers()
    }
  })

  it('remembers after the last parent leaves that its microphone sent nothing, until one is heard sending', async () => {
    const { publisher, room } = await mountNursery()
    vi.useFakeTimers()
    const microphone = liveKit.module.createLocalAudioTrack.getMockImplementation()!
    try {
      let bytes = 0
      let more = 0
      liveKit.module.createLocalAudioTrack.mockImplementation(async () => Object.assign(await microphone(), { getSenderStats: async () => ({ bytesSent: bytes += more }) }) as never)
      const join = () => { room.remoteParticipants.set(phone, {}); room.emit('join') }
      const leave = () => { room.remoteParticipants.clear(); room.emit('leave') }
      room.state = 'connected'
      join()
      await vi.advanceTimersByTimeAsync(WAITING_MS * 5)
      expect(publisher.failed.value).toBe(true)
      leave()
      await vi.advanceTimersByTimeAsync(10 * 60_000)
      expect(publisher.failed.value).toBe(true)
      expect(light(publisher)).toContain('Camera or microphone failed')
      // Opening it again proves nothing.
      join()
      await vi.advanceTimersByTimeAsync(WAITING_MS * 2)
      expect(publisher.failed.value).toBe(true)
      expect(publisher.cameraOnly.value).toBe(false)
      leave()
      await vi.advanceTimersByTimeAsync(WAITING_MS)
      // It works again, and nobody touches the iPad.
      more = 40
      join()
      await vi.advanceTimersByTimeAsync(WAITING_MS * 3)
      expect(publisher.failed.value).toBe(false)
      expect(light(publisher)).toContain('Streaming')
      leave()
      await vi.advanceTimersByTimeAsync(WAITING_MS)
      expect(publisher.failed.value).toBe(false)
    } finally {
      liveKit.module.createLocalAudioTrack.mockImplementation(microphone)
      vi.useRealTimers()
    }
  })

  it('stops saying Ready when the permission lapses while nobody watches', async () => {
    browser(false)
    const query = vi.spyOn(navigator.permissions, 'query').mockResolvedValue({ state: 'granted' } as PermissionStatus)
    localStorage.clear()
    forgetCaptureMemoryForTests()
    vi.useFakeTimers()
    try {
      let publisher!: ReturnType<typeof useMonitorPublisher>
      mount(defineComponent({ setup() { publisher = useMonitorPublisher(ref({ monitorEnabled: true }) as never); return () => null } }))
      await vi.advanceTimersByTimeAsync(100)
      expect(publisher.capture.value).toBe('ready')
      query.mockResolvedValue({ state: 'prompt' } as PermissionStatus)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(publisher.capture.value).toBe('ask')
      // Nothing was opened to find out.
      expect(liveKit.module.createLocalVideoTrack).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('connects once this device is set up, if Monitor was already on', async () => {
    startsWith = null
    mount(defineComponent({ setup() { useMonitorPublisher(ref({ monitorEnabled: true }) as never); return () => null } }))
    startsWith = nursery
    await idle()
    expect(liveKit.FakeRoom.last).toBeNull()
    credential.value = nursery
    await vi.waitFor(() => expect(liveKit.FakeRoom.last?.state).toBe('connected'))
  })

  it('tells a waiting phone while the question is still unanswered on the iPad', async () => {
    vi.spyOn(navigator.permissions, 'query').mockResolvedValue({ state: 'prompt' } as PermissionStatus)
    const { publisher, room } = await mountNursery()
    liveKit.gate.open = new Promise(() => undefined)
    vi.useFakeTimers()
    try {
      room.remoteParticipants.set(phone, {})
      room.emit('join')
      await vi.advanceTimersByTimeAsync(1_600)
      expect(told(room)).toEqual(['ask'])
      // One who joins while it waits hears so at once too.
      const before = told(room).length
      room.remoteParticipants.set('9b1d0e52-3f0c-4e6a-8a55-0c5d6f1e2a34', {})
      room.emit('join')
      await vi.advanceTimersByTimeAsync(10)
      expect(told(room).length).toBe(before + 1)
      await vi.advanceTimersByTimeAsync(WAITING_MS * 2 + 100)
      expect(publisher.publishing.value).toBe(false)
      // Each time it is seen anew, and at once.
      expect(told(room).length).toBeGreaterThanOrEqual(2)
      expect(new Set(told(room))).toEqual(new Set(['ask']))
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('nursery publishing', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    liveKit.created.video = 0
    liveKit.created.audio = 0
    liveKit.FakeRoom.last = null
    liveKit.gate.open = Promise.resolve()
    liveKit.roomGate.open = Promise.resolve()
    modes.length = 0
  })

  it("publishes one camera and one microphone when an iOS parent's two connections join at once", async () => {
    const { publisher, room } = await mountNursery()
    liveKit.gate.open = new Promise(resolve => { liveKit.gate.release = () => resolve() })
    room.remoteParticipants.set(`${phone}:audio`, {})
    room.emit('join')
    room.remoteParticipants.set(`${phone}:video`, {})
    room.emit('join')
    await settle()
    // Both joins have had every chance to reach the camera before it opens.
    await idle()
    liveKit.gate.release()
    await vi.waitFor(() => expect(room.localParticipant.publishTrack).toHaveBeenCalledTimes(2))
    await idle()

    expect(publisher.viewerCount.value).toBe(1)
    // A second camera open would also surface here: under vitest the second,
    // concurrent lazy import can resolve to the real SDK, which fails.
    expect(publisher.error.value).toBeNull()
    expect(liveKit.created).toEqual({ video: 1, audio: 1 })
    expect(room.localParticipant.publishTrack).toHaveBeenCalledTimes(2)
  })

  it('stops and unpublishes everything it published once the last viewer leaves', async () => {
    const { room } = await mountNursery()
    room.remoteParticipants.set(`${phone}:audio`, {})
    room.emit('join')
    room.remoteParticipants.set(`${phone}:video`, {})
    room.emit('join')
    await vi.waitFor(() => expect(room.localParticipant.publishTrack).toHaveBeenCalledTimes(2))
    room.remoteParticipants.clear()
    room.emit('leave')
    await vi.waitFor(() => expect(room.localParticipant.unpublishTrack).toHaveBeenCalledTimes(2))
    await vi.waitFor(() => expect(modes.at(-1)).toBe('light'))
  })

  it('does not let a slow stop close the room of a reconnect that happened meanwhile', async () => {
    const settings = ref({ monitorEnabled: true })
    let publisher!: ReturnType<typeof useMonitorPublisher>
    mount(defineComponent({ setup() { publisher = useMonitorPublisher(settings as never); return () => null } }))
    await vi.waitFor(() => expect(liveKit.FakeRoom.last?.state).toBe('connected'))
    const first = liveKit.FakeRoom.last!
    liveKit.gate.open = new Promise(resolve => { liveKit.gate.release = () => resolve() })
    first.remoteParticipants.set(`${phone}:video`, {})
    first.emit('join')
    await settle()

    // Switched off while the camera is still opening, then straight back on.
    settings.value = { monitorEnabled: false }
    await idle()
    settings.value = { monitorEnabled: true }
    await vi.waitFor(() => expect(liveKit.FakeRoom.last).not.toBe(first))
    const second = liveKit.FakeRoom.last!
    await vi.waitFor(() => expect(second.state).toBe('connected'))
    liveKit.gate.release()
    await vi.waitFor(() => expect(first.disconnect).toHaveBeenCalled())
    await idle()

    expect(second.disconnect).not.toHaveBeenCalled()
    expect(publisher.state.value).toBe('connected')
  })

  it('republishes the microphone when the system ends it (an iOS media-services reset)', async () => {
    const { room } = await mountNursery()
    room.remoteParticipants.set(`${phone}:video`, {})
    room.emit('join')
    await vi.waitFor(() => expect(room.localParticipant.publishTrack).toHaveBeenCalledTimes(2))
    const microphone = await (liveKit.module.createLocalAudioTrack as unknown as { mock: { results: { value: Promise<{ end: () => void }> }[] } })
      .mock.results[0].value
    modes.length = 0
    microphone.end()
    await vi.waitFor(() => expect(room.localParticipant.publishTrack).toHaveBeenCalledTimes(3))
    // The camera goes on.
    expect(liveKit.created).toEqual({ video: 1, audio: 2 })
    expect(modes).toEqual(['nursery'])
  })

  it('keeps its microphone when the page before it finishes closing', async () => {
    const watched = async () => {
      const mounted = await mountNursery()
      mounted.room.remoteParticipants.set(`${phone}:video`, {})
      mounted.room.emit('join')
      await vi.waitFor(() => expect(mounted.room.localParticipant.publishTrack).toHaveBeenCalledTimes(2))
      return mounted
    }
    const before = await watched()
    before.wrapper.unmount()
    liveKit.FakeRoom.last = null
    const { wrapper } = await watched()
    // Longer than the old page waits before it switches the session back.
    await new Promise(resolve => setTimeout(resolve, 700))
    expect(modes.at(-1)).toBe('nursery')
    wrapper.unmount()
    await vi.waitFor(() => expect(modes.at(-1)).toBe('light'))
  })

  it('leaves the record-capable audio session alone during a camera flip', async () => {
    const { publisher, room } = await mountNursery()
    room.remoteParticipants.set(`${phone}:video`, {})
    room.emit('join')
    await vi.waitFor(() => expect(room.localParticipant.publishTrack).toHaveBeenCalledTimes(2))
    modes.length = 0
    await publisher.flipCamera()
    // No playback-only switch in the middle of a restart, nor any other: the microphone runs on.
    await idle()
    expect(modes).toEqual([])
    // The sound goes on.
    expect(liveKit.created).toEqual({ video: 2, audio: 1 })
  })

  it('captures the microphone with AGC on and echo cancellation and noise suppression off', async () => {
    const { room } = await mountNursery()
    room.remoteParticipants.set(`${phone}:video`, {})
    room.emit('join')
    await vi.waitFor(() => expect(room.localParticipant.publishTrack).toHaveBeenCalledTimes(2))
    expect(liveKit.module.createLocalAudioTrack).toHaveBeenCalledWith({
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: true,
      channelCount: 1
    })
  })

  it('publishes the microphone without Opus DTX, so quiet sound is sent rather than comfort noise', async () => {
    const { room } = await mountNursery()
    room.remoteParticipants.set(`${phone}:video`, {})
    room.emit('join')
    await vi.waitFor(() => expect(room.localParticipant.publishTrack).toHaveBeenCalledTimes(2))
    expect(room.localParticipant.publishTrack).toHaveBeenCalledWith(expect.anything(), { source: 'microphone', dtx: false })
    expect(room.localParticipant.publishTrack).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ source: 'camera' }))
  })

  it('uses the same microphone constraints for the setup check', async () => {
    const { publisher } = await mountNursery()
    await publisher.previewCamera(document.createElement('video'))
    expect(liveKit.module.createLocalAudioTrack).toHaveBeenCalledWith(expect.objectContaining({
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: true
    }))
  })

  describe('camera frame rate', () => {
    const range = { ideal: 15, max: 15, min: 5 }
    const overconstrained = () => Object.assign(new Error('Constraint frameRate cannot be satisfied'), { name: 'OverconstrainedError' })
    const videoCalls = () => (liveKit.module.createLocalVideoTrack as unknown as { mock: { calls: [Record<string, unknown>][] } }).mock.calls

    it('asks for a 5 to 15 fps range so exposure can lengthen in the dark', async () => {
      const { room } = await mountNursery()
      room.remoteParticipants.set(`${phone}:video`, {})
      room.emit('join')
      await vi.waitFor(() => expect(room.localParticipant.publishTrack).toHaveBeenCalledTimes(2))
      expect(videoCalls()).toHaveLength(1)
      expect(videoCalls()[0][0]).toMatchObject({ facingMode: 'user', frameRate: range })
    })

    it('retries once with a plain 15 when the range is rejected, and publishes', async () => {
      liveKit.module.createLocalVideoTrack.mockImplementationOnce(() => Promise.reject(overconstrained()))
      const { publisher, room } = await mountNursery()
      room.remoteParticipants.set(`${phone}:video`, {})
      room.emit('join')
      await vi.waitFor(() => expect(room.localParticipant.publishTrack).toHaveBeenCalledTimes(2))
      expect(videoCalls().map(call => call[0].frameRate)).toEqual([range, 15])
      expect(publisher.error.value).toBeNull()
    })

    it('also retries when the rejection is a plain object, not an Error instance', async () => {
      liveKit.module.createLocalVideoTrack.mockImplementationOnce(() => Promise.reject({ name: 'OverconstrainedError', constraint: 'frameRate' }))
      const { publisher, room } = await mountNursery()
      room.remoteParticipants.set(`${phone}:video`, {})
      room.emit('join')
      await vi.waitFor(() => expect(room.localParticipant.publishTrack).toHaveBeenCalledTimes(2))
      expect(videoCalls().map(call => call[0].frameRate)).toEqual([range, 15])
      expect(publisher.error.value).toBeNull()
    })

    it('retries on a constraint-carrying rejection with no name', async () => {
      liveKit.module.createLocalVideoTrack.mockImplementationOnce(() => Promise.reject({ constraint: 'frameRate' }))
      const { room } = await mountNursery()
      room.remoteParticipants.set(`${phone}:video`, {})
      room.emit('join')
      await vi.waitFor(() => expect(room.localParticipant.publishTrack).toHaveBeenCalledTimes(2))
      expect(videoCalls().map(call => call[0].frameRate)).toEqual([range, 15])
    })

    it('does not retry other failures', async () => {
      liveKit.module.createLocalVideoTrack.mockImplementationOnce(() => Promise.reject(new Error('Permission denied')))
      const { publisher, room } = await mountNursery()
      room.remoteParticipants.set(`${phone}:video`, {})
      room.emit('join')
      await vi.waitFor(() => expect(publisher.error.value).toBe('Sound only: Permission denied'))
      expect(videoCalls()).toHaveLength(1)
    })

    it('uses the range, and the same fallback, for the preview and a flip', async () => {
      liveKit.module.createLocalVideoTrack.mockImplementationOnce(() => Promise.reject(overconstrained()))
      const { publisher } = await mountNursery()
      await publisher.previewCamera(document.createElement('video'))
      expect(videoCalls().map(call => call[0].frameRate)).toEqual([range, 15])
      expect(publisher.error.value).toBeNull()

      await publisher.flipCamera()
      expect(videoCalls()[2][0]).toMatchObject({ facingMode: 'environment', frameRate: range })
    })
  })
})

describe('switching the nursery monitor off mid-connect', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    liveKit.created.video = 0
    liveKit.created.audio = 0
    liveKit.FakeRoom.last = null
    liveKit.gate.open = Promise.resolve()
    liveKit.roomGate.open = Promise.resolve()
    modes.length = 0
  })

  const hold = (target: { open: Promise<void>; release: () => void }) => {
    target.open = new Promise(resolve => { target.release = () => resolve() })
  }
  const tracksFrom = async (create: unknown) => Promise.all(
    (create as { mock: { results: { value: Promise<{ stop: ReturnType<typeof vi.fn> }> }[] } }).mock.results.map(result => result.value)
  )
  const videoTracks = () => tracksFrom(liveKit.module.createLocalVideoTrack)
  const audioTracks = () => tracksFrom(liveKit.module.createLocalAudioTrack)

  const mountWith = (settings: { value: { monitorEnabled: boolean } }) => {
    let publisher!: ReturnType<typeof useMonitorPublisher>
    const wrapper = mount(defineComponent({
      setup() {
        publisher = useMonitorPublisher(settings as never)
        return () => null
      }
    }))
    return { wrapper, publisher: () => publisher }
  }

  it('never opens a room when switched off while the media token is on its way', async () => {
    let sendToken!: () => void
    vi.mocked(getMediaToken).mockImplementationOnce(() => new Promise(resolve => {
      sendToken = () => resolve({ token: 'jwt', wsUrl: 'wss://test', roomName: 'room', role: 'monitor', purpose: 'video' } as never)
    }))
    const settings = ref({ monitorEnabled: true })
    const { publisher } = mountWith(settings)
    await vi.waitFor(() => expect(getMediaToken).toHaveBeenCalledTimes(1))

    settings.value = { monitorEnabled: false }
    await idle()
    sendToken()
    await idle()

    expect(liveKit.FakeRoom.last).toBeNull()
    expect(liveKit.created).toEqual({ video: 0, audio: 0 })
    expect(publisher().state.value).toBe('disabled')
  })

  it('leaves the room, and never starts the camera, when switched off while the room is connecting', async () => {
    hold(liveKit.roomGate)
    const settings = ref({ monitorEnabled: true })
    const { publisher } = mountWith(settings)
    await vi.waitFor(() => expect(liveKit.FakeRoom.last?.connect).toHaveBeenCalled())
    const room = liveKit.FakeRoom.last!

    settings.value = { monitorEnabled: false }
    await idle()
    liveKit.roomGate.release()
    await idle()
    expect(room.disconnect).toHaveBeenCalled()

    // A parent joining that room afterwards must not turn the camera on.
    room.remoteParticipants.set(`${phone}:video`, {})
    room.emit('join')
    await idle()

    expect(liveKit.created).toEqual({ video: 0, audio: 0 })
    expect(room.localParticipant.publishTrack).not.toHaveBeenCalled()
    expect(publisher().state.value).toBe('disabled')
    expect(publisher().viewerCount.value).toBe(0)
  })

  it('never opens a room or the camera when the page closes while the media token is on its way', async () => {
    let sendToken!: () => void
    vi.mocked(getMediaToken).mockImplementationOnce(() => new Promise(resolve => {
      sendToken = () => resolve({ token: 'jwt', wsUrl: 'wss://test', roomName: 'room', role: 'monitor', purpose: 'video' } as never)
    }))
    const { wrapper } = mountWith(ref({ monitorEnabled: true }))
    await vi.waitFor(() => expect(getMediaToken).toHaveBeenCalledTimes(1))

    wrapper.unmount()
    await idle()
    sendToken()
    await idle()

    expect(liveKit.FakeRoom.last).toBeNull()
    expect(liveKit.created).toEqual({ video: 0, audio: 0 })
  })

  it.each([
    ['microphone', 'createLocalAudioTrack'], ['camera', 'createLocalVideoTrack']
  ] as const)('stops a %s that was still opening when switched off, without publishing it', async (which, create) => {
    const settings = ref({ monitorEnabled: true })
    const { publisher } = mountWith(settings)
    await vi.waitFor(() => expect(liveKit.FakeRoom.last?.state).toBe('connected'))
    const room = liveKit.FakeRoom.last!
    const make = liveKit.module[create].getMockImplementation()!
    let release!: () => void
    const closed = new Promise<void>(resolve => { release = resolve })
    let opening!: { stop: ReturnType<typeof vi.fn> }
    liveKit.module[create].mockImplementationOnce(() => closed.then(async () => (opening = await make())) as never)
    room.remoteParticipants.set(`${phone}:video`, {})
    room.emit('join')
    await vi.waitFor(() => expect(liveKit.module[create]).toHaveBeenCalled())

    settings.value = { monitorEnabled: false }
    await idle()
    // The one that was on goes off at once, not when the other has opened.
    for (const { value } of liveKit.module.createLocalAudioTrack.mock.results) {
      if (which === 'camera') expect((await value).stop).toHaveBeenCalled()
    }
    release()
    await idle()

    expect(opening.stop).toHaveBeenCalled()
    expect(room.localParticipant.publishTrack).toHaveBeenCalledTimes(which === 'camera' ? 1 : 0)
    expect(liveKit.created).toEqual({ audio: 1, video: which === 'camera' ? 1 : 0 })
    expect(modes.at(-1)).toBe('light')
    expect(publisher().state.value).toBe('disabled')
  })

  it('ignores a parent joining the old room after the monitor is switched off', async () => {
    const settings = ref({ monitorEnabled: true })
    mountWith(settings)
    await vi.waitFor(() => expect(liveKit.FakeRoom.last?.state).toBe('connected'))
    const room = liveKit.FakeRoom.last!

    settings.value = { monitorEnabled: false }
    await idle()
    // The fake room still reports itself connected, as a real one can while
    // its disconnect is in flight.
    room.remoteParticipants.set(`${phone}:video`, {})
    room.emit('join')
    await idle()

    expect(liveKit.created).toEqual({ video: 0, audio: 0 })
  })

  it('closes the unused peer connection of an attempt that never reached the server', async () => {
    const { roomGate, FakeRoom } = liveKit
    const open = roomGate.open
    let fail!: (cause: Error) => void
    roomGate.open = new Promise<void>((_, reject) => { fail = reject })
    try {
      FakeRoom.last = null
      const { publisher } = mountWith(ref({ monitorEnabled: true }))
      await vi.waitFor(() => expect(FakeRoom.last?.connect).toHaveBeenCalled())
      const { engine } = FakeRoom.last!
      fail(new Error('could not establish signal connection'))
      await vi.waitFor(() => expect(publisher().state.value).toBe('reconnecting'))
      expect(engine.pcManager.close).toHaveBeenCalledTimes(1)
    } finally {
      roomGate.open = open
    }
  })

  it('stays switched off, with no error, when closing the room makes a publish in flight fail', async () => {
    const settings = ref({ monitorEnabled: true })
    const { publisher } = mountWith(settings)
    await vi.waitFor(() => expect(liveKit.FakeRoom.last?.state).toBe('connected'))
    const room = liveKit.FakeRoom.last!
    let failPublish!: () => void
    room.localParticipant.publishTrack.mockImplementationOnce(() => new Promise((_, reject) => {
      failPublish = () => reject(new Error('engine not connected'))
    }))
    room.remoteParticipants.set(`${phone}:video`, {})
    room.emit('join')
    await vi.waitFor(() => expect(room.localParticipant.publishTrack).toHaveBeenCalledTimes(1))

    settings.value = { monitorEnabled: false }
    await idle()
    failPublish()
    await idle()

    const [microphone] = await audioTracks()
    expect(microphone.stop).toHaveBeenCalled()
    expect(publisher().state.value).toBe('disabled')
    expect(publisher().error.value).toBeNull()
  })

  it('stops a microphone whose publish failed, and publishes a fresh one after the reconnect', async () => {
    const { publisher } = mountWith(ref({ monitorEnabled: true }))
    await vi.waitFor(() => expect(liveKit.FakeRoom.last?.state).toBe('connected'))
    const room = liveKit.FakeRoom.last!
    room.localParticipant.publishTrack.mockRejectedValueOnce(new Error('engine not connected'))
    room.remoteParticipants.set(`${phone}:video`, {})
    room.emit('join')
    await vi.waitFor(() => expect(publisher().state.value).toBe('error'))
    const [failed] = await audioTracks()
    expect(failed.stop).toHaveBeenCalled()

    room.emit('reconnected')
    await vi.waitFor(() => expect(room.localParticipant.publishTrack).toHaveBeenCalledTimes(3))
    expect(liveKit.created).toEqual({ audio: 2, video: 1 })
    expect(publisher().state.value).toBe('connected')
  })

  it('stops only the camera when its publish failed, and sends a fresh one by itself', async () => {
    const { publisher } = mountWith(ref({ monitorEnabled: true }))
    await vi.waitFor(() => expect(liveKit.FakeRoom.last?.state).toBe('connected'))
    const room = liveKit.FakeRoom.last!
    const publish = room.localParticipant.publishTrack.getMockImplementation()!
    room.localParticipant.publishTrack.mockImplementationOnce(publish).mockRejectedValueOnce(new Error('timed out'))
    room.remoteParticipants.set(`${phone}:video`, {})
    room.emit('join')
    await vi.waitFor(() => expect(publisher().error.value).toBe('Sound only: timed out'))
    expect(publisher().state.value).toBe('connected')
    expect(publisher().failed.value).toBe(false)
    const [failed] = await videoTracks()
    expect(failed.stop).toHaveBeenCalled()
    await vi.waitFor(() => expect(publisher().publishing.value).toBe(true), 3_000)
    const [microphone] = await audioTracks()
    expect(microphone.stop).not.toHaveBeenCalled()
    expect(liveKit.created).toEqual({ audio: 1, video: 2 })
  })

  it('keeps opening and publishing the camera through a brief reconnect', async () => {
    mountWith(ref({ monitorEnabled: true }))
    await vi.waitFor(() => expect(liveKit.FakeRoom.last?.state).toBe('connected'))
    const room = liveKit.FakeRoom.last!
    hold(liveKit.gate)
    room.remoteParticipants.set(`${phone}:video`, {})
    room.emit('join')
    await settle()

    room.state = 'reconnecting'
    liveKit.gate.release()
    await vi.waitFor(() => expect(room.localParticipant.publishTrack).toHaveBeenCalledTimes(2))
    room.state = 'connected'

    const [camera] = await videoTracks()
    expect(camera.stop).not.toHaveBeenCalled()
    expect(room.localParticipant.unpublishTrack).not.toHaveBeenCalled()
  })

  it("does not let a replaced room's late disconnect stop the new room's camera or schedule a reconnect", async () => {
    const { publisher } = mountWith(ref({ monitorEnabled: true }))
    await vi.waitFor(() => expect(liveKit.FakeRoom.last?.state).toBe('connected'))
    const first = liveKit.FakeRoom.last!

    await publisher().connect()
    const second = liveKit.FakeRoom.last!
    expect(second).not.toBe(first)
    expect(first.disconnect).toHaveBeenCalled()
    second.remoteParticipants.set(`${phone}:video`, {})
    second.emit('join')
    await vi.waitFor(() => expect(second.localParticipant.publishTrack).toHaveBeenCalledTimes(2))

    // The server's word that the first room is gone arrives late.
    first.emit('disconnected', 2)
    await idle()

    const [camera] = await videoTracks()
    expect(camera.stop).not.toHaveBeenCalled()
    expect(second.localParticipant.unpublishTrack).not.toHaveBeenCalled()
    expect(publisher().state.value).toBe('connected')
    expect(publisher().viewerCount.value).toBe(1)
  })

  it('moves to its new room by itself when it joins another family', async () => {
    const { publisher, room } = await mountNursery()
    credential.value = { ...nursery, householdId: 'other-family' }
    await vi.waitFor(() => expect(liveKit.FakeRoom.last).not.toBe(room))
    await vi.waitFor(() => expect(publisher.state.value).toBe('connected'))
    expect(room.disconnect).toHaveBeenCalled()
    expect(getMediaToken).toHaveBeenCalledTimes(2)
    // The server closing the old room late must not disturb the new one.
    room.emit('disconnected', 5)
    await idle()
    expect(publisher.state.value).toBe('connected')
    publisher.disconnect()
  })

  it('stops its camera and microphone, and stops asking, once its nursery is removed', async () => {
    const { publisher, room } = await mountNursery()
    room.remoteParticipants.set(`${phone}:video`, {})
    room.emit('join')
    await vi.waitFor(() => expect(room.localParticipant.publishTrack).toHaveBeenCalledTimes(2))
    const tracks = (room.localParticipant.publishTrack.mock.calls as unknown as [{ stop: () => void }][]).map(([published]) => published)
    vi.mocked(getMediaToken).mockRejectedValueOnce(new MonitorApiError(401, 'Device authorization failed'))
    room.emit('disconnected', 5)
    await vi.waitFor(() => { for (const track of tracks) expect(track.stop).toHaveBeenCalled() })
    await vi.waitFor(() => expect(publisher.state.value).toBe('error'), { timeout: 3000 })
    expect(publisher.error.value).toBe('This device no longer has access to the monitor')
    const asked = vi.mocked(getMediaToken).mock.calls.length
    await new Promise(resolve => setTimeout(resolve, 2500))
    expect(getMediaToken).toHaveBeenCalledTimes(asked)
    expect(publisher.viewerCount.value).toBe(0)
  })

  it('goes on asking while the server has trouble, as with a wrong key, and comes back by itself', async () => {
    const { publisher, room } = await mountNursery()
    const busy = new MonitorApiError(503, 'Service unavailable')
    vi.mocked(getMediaToken).mockRejectedValueOnce(busy).mockRejectedValueOnce(busy)
    room.emit('disconnected', 5)
    await vi.waitFor(() => expect(publisher.error.value).toBe('Service unavailable'), { timeout: 3000 })
    expect(publisher.state.value).toBe('reconnecting')
    await vi.waitFor(() => expect(publisher.state.value).toBe('connected'), { timeout: 9000 })
    publisher.disconnect()
  }, 15_000)

  it('stays put when its credential is saved again unchanged', async () => {
    const { publisher, room } = await mountNursery()
    credential.value = { ...nursery, displayName: 'Renamed' }
    await idle()
    expect(liveKit.FakeRoom.last).toBe(room)
    publisher.disconnect()
  })
})

// What livekit-client 2.26 does when it can't resume (a server restart or
// crash): it reports every parent gone, closes the connection, opens a new one,
// reopens and publishes the same tracks itself, and only then says Reconnected.
// An unpublish in between waits 15 s on the closed connection and then makes
// LiveKit start the whole reconnect over.
describe('a full LiveKit reconnect', () => {
  type FakeRoom = InstanceType<typeof liveKit.FakeRoom>
  type FakeTrack = { stop: ReturnType<typeof vi.fn>; end: () => void; reopened: () => void }

  beforeEach(() => {
    vi.clearAllMocks()
    liveKit.created.video = 0
    liveKit.created.audio = 0
    liveKit.FakeRoom.last = null
    liveKit.gate.open = Promise.resolve()
    liveKit.roomGate.open = Promise.resolve()
    modes.length = 0
  })

  const join = (room: FakeRoom) => {
    room.remoteParticipants.set(`${phone}:video`, {})
    room.emit('join')
  }
  const lose = (room: FakeRoom) => {
    room.remoteParticipants.clear()
    room.emit('leave')
    room.state = 'reconnecting'
    room.emit('reconnecting')
  }
  const recover = (room: FakeRoom, parents = true) => {
    for (const track of room.trackPublications.keys()) (track as FakeTrack).reopened()
    if (parents) room.remoteParticipants.set(`${phone}:video`, {})
    room.state = 'connected'
    room.emit('state', 'connected')
    room.emit('reconnected')
  }
  const asking = vi.spyOn(navigator.permissions, 'query')
  const permission = (state: string) =>
    asking.mockImplementation(async () => ({ state }) as PermissionStatus)
  const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms)
  const busy = () => Promise.reject(Object.assign(new Error('Could not start audio source'), { name: 'NotReadableError' }))
  const openMicrophone = liveKit.module.createLocalAudioTrack as unknown as ReturnType<typeof vi.fn>
  const openedMicrophone = openMicrophone.getMockImplementation()!
  afterEach(() => {
    openMicrophone.mockImplementation(openedMicrophone)
    vi.useRealTimers()
    asking.mockReset()
  })

  const watched = async () => {
    const settings = ref({ monitorEnabled: true })
    let publisher!: ReturnType<typeof useMonitorPublisher>
    const wrapper = mount(defineComponent({ setup() { publisher = useMonitorPublisher(settings as never); return () => null } }))
    await vi.waitFor(() => expect(publisher.state.value).toBe('connected'))
    const room = liveKit.FakeRoom.last!
    join(room)
    await vi.waitFor(() => expect(room.trackPublications.size).toBe(2))
    await idle()
    return { settings, wrapper, publisher, room, tracks: [...room.trackPublications.keys()] as FakeTrack[] }
  }

  it('leaves the camera and microphone to LiveKit, through several in a row', async () => {
    const { publisher, room, tracks } = await watched()
    for (let restart = 0; restart < 3; restart++) {
      lose(room)
      await idle()
      recover(room)
      await idle()
    }
    expect(room.unpublishedWhile).toEqual([])
    for (const track of tracks) expect(track.stop).not.toHaveBeenCalled()
    expect(liveKit.created).toEqual({ video: 1, audio: 1 })
    expect(liveKit.FakeRoom.last).toBe(room)
    expect(publisher.state.value).toBe('connected')
    expect(publisher.viewerCount.value).toBe(1)
  })

  it('turns both off once reconnected if the last parent left meanwhile, and on again for the next', async () => {
    const { room, tracks } = await watched()
    lose(room)
    await idle()
    recover(room, false)
    await vi.waitFor(() => expect(room.trackPublications.size).toBe(0))
    for (const track of tracks) expect(track.stop).toHaveBeenCalled()
    expect(room.unpublishedWhile).toEqual(['connected', 'connected'])
    await vi.waitFor(() => expect(modes.at(-1)).toBe('light'))

    join(room)
    await vi.waitFor(() => expect(room.trackPublications.size).toBe(2))
    expect(liveKit.created).toEqual({ video: 2, audio: 2 })
  })

  it('turns both off, for good, when LiveKit gives up', async () => {
    const { publisher, room, tracks } = await watched()
    lose(room)
    vi.mocked(getMediaToken).mockRejectedValueOnce(new MonitorApiError(401, 'Device authorization failed'))
    room.emit('disconnected', 5)
    await idle()
    for (const track of tracks) {
      expect(track.stop).toHaveBeenCalledTimes(1)
      // LiveKit was in the middle of reopening it.
      track.reopened()
      expect(track.stop).toHaveBeenCalledTimes(2)
    }
    await vi.waitFor(() => expect(publisher.state.value).toBe('error'), { timeout: 3000 })
    expect(liveKit.created).toEqual({ video: 1, audio: 1 })
  })

  it.each(['switched off', 'closed'])('turns both off at once, for good, when the monitor is %s meanwhile', async how => {
    const { settings, wrapper, room, tracks } = await watched()
    lose(room)
    await idle()
    if (how === 'closed') wrapper.unmount()
    else settings.value = { monitorEnabled: false }
    await idle()
    expect(room.disconnect).toHaveBeenCalled()
    for (const track of tracks) {
      expect(track.stop).toHaveBeenCalledTimes(1)
      track.reopened()
      expect(track.stop).toHaveBeenCalledTimes(2)
    }
    expect(liveKit.created).toEqual({ video: 1, audio: 1 })
    expect(liveKit.FakeRoom.last).toBe(room)
  })

  it('opens a fresh room when LiveKit could not publish the microphone again', async () => {
    const { room, tracks } = await watched()
    lose(room)
    await idle()
    room.trackPublications.delete(tracks[1])
    recover(room)
    await vi.waitFor(() => expect(liveKit.FakeRoom.last).not.toBe(room))
    const fresh = liveKit.FakeRoom.last!
    await vi.waitFor(() => expect(fresh.state).toBe('connected'))
    join(fresh)
    await vi.waitFor(() => expect(fresh.trackPublications.size).toBe(2))
    expect(room.disconnect).toHaveBeenCalled()
    for (const track of tracks) expect(track.stop).toHaveBeenCalled()
    expect(liveKit.created).toEqual({ video: 2, audio: 2 })
  })

  it('opens a fresh room when the system ends the microphone meanwhile', async () => {
    const { room, tracks } = await watched()
    lose(room)
    await idle()
    tracks[1].end()
    await vi.waitFor(() => expect(liveKit.FakeRoom.last).not.toBe(room))
    await idle()
    expect(room.unpublishedWhile).not.toContain('reconnecting')
    expect(room.disconnect).toHaveBeenCalled()
    for (const track of tracks) expect(track.stop).toHaveBeenCalled()
  })

  it('recovers when it starts while the camera is still opening for a parent who just joined', async () => {
    const { publisher, room } = await mountNursery()
    liveKit.gate.open = new Promise(resolve => { liveKit.gate.release = () => resolve() })
    join(room)
    await settle()
    lose(room)
    liveKit.gate.release()
    await vi.waitFor(() => expect(liveKit.FakeRoom.last).not.toBe(room))
    const fresh = liveKit.FakeRoom.last!
    await vi.waitFor(() => expect(fresh.state).toBe('connected'))
    join(fresh)
    await vi.waitFor(() => expect(fresh.trackPublications.size).toBe(2))
    expect(room.unpublishedWhile).toEqual([])
    expect(room.trackPublications.size).toBe(0)
    expect(publisher.error.value).toBeNull()
  })

  describe('when the camera or microphone does not open', () => {
    it('opens a fresh room, with both off, when LiveKit waits too long to send them again', async () => {
      const { publisher, room, tracks } = await watched()
      vi.useFakeTimers()
      lose(room)
      // A server that is simply away is LiveKit's to wait for.
      await pass(60_000)
      expect(liveKit.FakeRoom.last).toBe(room)

      // Connected again, it takes the tracks down to reopen them, and never says Reconnected.
      room.emit('unpublished')
      await pass(9_000)
      expect(liveKit.FakeRoom.last).toBe(room)
      await pass(2_000)
      expect(room.disconnect).toHaveBeenCalled()
      for (const track of tracks) expect(track.stop).toHaveBeenCalled()
      await vi.waitFor(() => expect(liveKit.FakeRoom.last?.state).toBe('connected'))
      const fresh = liveKit.FakeRoom.last!
      expect(fresh).not.toBe(room)

      // Nobody is watching: everything stays off, even if the old request is answered now.
      await pass(60_000)
      expect(liveKit.created).toEqual({ video: 1, audio: 1 })
      for (const track of tracks) {
        track.stop.mockClear()
        track.reopened()
        expect(track.stop).toHaveBeenCalled()
      }
      join(fresh)
      await vi.waitFor(() => expect(fresh.trackPublications.size).toBe(2))
      expect(publisher.state.value).toBe('connected')
    })

    it('says somebody must tap Allow when it is LiveKit whose request waits', async () => {
      const { publisher, room } = await watched()
      vi.useFakeTimers()
      lose(room)
      await pass(60_000)
      expect(publisher.asking.value).toBe(false)
      room.emit('unpublished')
      await pass(9_000)
      expect(publisher.asking.value).toBe(true)
      expect(publisher.failed.value).toBe(false)
      recover(room)
      await pass(100)
      expect(publisher.asking.value).toBe(false)
    })

    it('does not open a fresh room when LiveKit does send them again in time', async () => {
      const { room } = await watched()
      vi.useFakeTimers()
      lose(room)
      room.emit('unpublished')
      await pass(5_000)
      recover(room)
      await pass(60_000)
      expect(liveKit.FakeRoom.last).toBe(room)
    })

    it('keeps trying a busy microphone in the fresh room, ever less often, until it opens', async () => {
      const { publisher, room, tracks } = await watched()
      vi.useFakeTimers()
      lose(room)
      room.trackPublications.delete(tracks[1])
      openMicrophone.mockClear().mockImplementation(busy)
      recover(room)
      await vi.waitFor(() => expect(liveKit.FakeRoom.last).not.toBe(room))
      const fresh = liveKit.FakeRoom.last!
      await vi.waitFor(() => expect(fresh.state).toBe('connected'))
      join(fresh)
      await vi.waitFor(() => expect(publisher.state.value).toBe('error'))
      expect(publisher.error.value).toBe('Could not start audio source')

      await pass(14_000)
      expect(publisher.state.value).toBe('error')
      // At once, then after about 1, 2, 4 and 8 s: not a tight loop.
      expect(openMicrophone.mock.calls.length).toBeGreaterThanOrEqual(3)
      expect(openMicrophone.mock.calls.length).toBeLessThanOrEqual(5)
      expect(fresh.trackPublications.size).toBe(0)

      openMicrophone.mockImplementation(openedMicrophone)
      await pass(17_000)
      expect(fresh.trackPublications.size).toBe(2)
      expect(publisher.state.value).toBe('connected')
      expect(publisher.error.value).toBeNull()
      expect(liveKit.FakeRoom.last).toBe(fresh)
      const calls = openMicrophone.mock.calls.length
      await pass(120_000)
      expect(openMicrophone).toHaveBeenCalledTimes(calls)
    })

    it('stops trying a busy microphone once nobody is watching', async () => {
      const { room } = await mountNursery()
      openMicrophone.mockClear().mockImplementation(busy)
      vi.useFakeTimers()
      join(room)
      await vi.waitFor(() => expect(openMicrophone).toHaveBeenCalled())
      room.remoteParticipants.clear()
      room.emit('leave')
      const calls = openMicrophone.mock.calls.length
      await pass(120_000)
      expect(openMicrophone).toHaveBeenCalledTimes(calls)
      expect(room.trackPublications.size).toBe(0)
    })

    it('does not ask again after a refusal until another parent joins', async () => {
      permission('prompt')
      const { publisher, room } = await mountNursery()
      openMicrophone.mockClear().mockImplementation(() => Promise.reject(Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' })))
      vi.useFakeTimers()
      join(room)
      await vi.waitFor(() => expect(publisher.state.value).toBe('error'))
      await pass(300_000)
      expect(openMicrophone).toHaveBeenCalledTimes(1)
      join(room)
      await pass(1_000)
      expect(openMicrophone).toHaveBeenCalledTimes(2)
    })

    it('leaves the camera off while a prompt for the microphone waits, asks once, and starts when it is answered', async () => {
      permission('prompt')
      const { publisher, room } = await mountNursery()
      let answer!: () => void
      const asked = new Promise<void>(resolve => { answer = resolve })
      let late: FakeTrack | undefined
      openMicrophone.mockClear().mockImplementationOnce(() => asked.then(async () => {
        late = await openedMicrophone() as unknown as FakeTrack
        return late as never
      }))
      vi.useFakeTimers()
      join(room)
      await pass(11_000)
      expect(room.trackPublications.size).toBe(0)
      expect(publisher.state.value).toBe('error')
      join(room)
      await pass(300_000)
      expect(openMicrophone).toHaveBeenCalledTimes(1)
      expect(liveKit.created.video).toBe(0)

      permission('granted')
      answer()
      await vi.waitFor(() => expect(room.trackPublications.size).toBe(2))
      expect(publisher.state.value).toBe('connected')
      expect(publisher.error.value).toBeNull()
      // The microphone that answered too late is off; a new one is sent.
      expect(late?.stop).toHaveBeenCalled()
      expect(room.trackPublications.has(late!)).toBe(false)
    })

    it('clears an old error once both are sent, even if a reconnect came in between', async () => {
      permission('granted')
      const { publisher, room } = await mountNursery()
      openMicrophone.mockClear().mockImplementationOnce(() => Promise.reject(new Error('Microphone is busy')))
      vi.useFakeTimers()
      join(room)
      await vi.waitFor(() => expect(publisher.error.value).toBe('Microphone is busy'))
      room.emit('reconnected')
      expect(publisher.state.value).toBe('connected')
      await vi.waitFor(() => expect(room.trackPublications.size).toBe(2))
      await pass(100)
      expect(publisher.error.value).toBeNull()
    })

    it('says why when a prompt that waited too long is refused, and does not ask again', async () => {
      permission('prompt')
      const { publisher, room } = await mountNursery()
      let refuse!: (cause: Error) => void
      openMicrophone.mockClear().mockImplementationOnce(() => new Promise((_, reject) => { refuse = reject }))
      vi.useFakeTimers()
      join(room)
      await pass(11_000)
      expect(publisher.error.value).toBe('The camera or microphone is waiting for permission')

      refuse(Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' }))
      await pass(300_000)
      expect(publisher.state.value).toBe('error')
      expect(publisher.error.value).toBe('Permission denied')
      expect(openMicrophone).toHaveBeenCalledTimes(1)
    })

    it('keeps sending the sound while the camera will not open again, and the picture once it does', async () => {
      const { publisher, room, tracks } = await watched()
      const openCamera = liveKit.module.createLocalVideoTrack as unknown as ReturnType<typeof vi.fn>
      const opened = openCamera.getMockImplementation()!
      vi.useFakeTimers()
      lose(room)
      room.trackPublications.delete(tracks[0])
      openCamera.mockImplementation(busy)
      try {
        recover(room)
        await vi.waitFor(() => expect(liveKit.FakeRoom.last).not.toBe(room))
        const fresh = liveKit.FakeRoom.last!
        await vi.waitFor(() => expect(fresh.state).toBe('connected'))
        join(fresh)
        await pass(20_000)
        const sent = () => [...fresh.trackPublications.keys()].map(track => (track as { kind: string }).kind)
        expect(sent()).toEqual(['audio'])
        expect(publisher.state.value).toBe('connected')
        const [microphone] = fresh.trackPublications.keys()
        openCamera.mockImplementation(opened)
        await pass(31_000)
        expect(sent()).toEqual(['audio', 'video'])
        expect((microphone as FakeTrack).stop).not.toHaveBeenCalled()
        expect(publisher.error.value).toBeNull()
      } finally {
        openCamera.mockImplementation(opened)
      }
    })

    // ---- One device in trouble, the other not ----
    const openCamera = liveKit.module.createLocalVideoTrack as unknown as ReturnType<typeof vi.fn>
    const openedCamera = openCamera.getMockImplementation()!
    afterEach(() => { openCamera.mockReset().mockImplementation(openedCamera) })
    const never = () => new Promise<never>(() => undefined)
    const sent = (room = liveKit.FakeRoom.last!) => [...room.trackPublications.keys()].map(track => (track as { kind: string }).kind)
    const told = (room = liveKit.FakeRoom.last!) =>
      room.localParticipant.publishData.mock.calls.map(([data]) => JSON.parse(new TextDecoder().decode(data)).capture)
    /** Only Chrome's "granted" lasts. */
    const chrome = (yes: boolean) => vi.spyOn(navigator, 'userAgent', 'get')
      .mockReturnValue(`AppleWebKit/605.1.15 (KHTML, like Gecko) ${yes ? 'Chrome/143.0.0.0' : 'Version/26.0'} Safari/604.1`)
    const begin = async (lasting: boolean, state: string) => {
      localStorage.clear()
      forgetCaptureMemoryForTests()
      chrome(lasting)
      vi.spyOn(navigator.permissions, 'query').mockImplementation(async () => ({ state }) as PermissionStatus)
      const mounted = await mountNursery()
      await idle()
      vi.useFakeTimers()
      return mounted
    }
    const offAndOn = async (settings: { value: { monitorEnabled: boolean } }) => {
      const before = liveKit.FakeRoom.last
      settings.value = { monitorEnabled: false }
      await pass(1_000)
      settings.value = { monitorEnabled: true }
      await pass(1_000)
      expect(liveKit.FakeRoom.last).not.toBe(before)
      join(liveKit.FakeRoom.last!)
      await pass(1_000)
    }

    it('sends the sound while the camera hangs, and the picture by itself once it works', async () => {
      const { publisher, room } = await begin(true, 'granted')
      openCamera.mockImplementation(never)
      join(room)
      await pass(1_000)
      expect(sent()).toEqual(['audio'])
      const [microphone] = room.trackPublications.keys()
      await pass(120_000)
      expect(sent()).toEqual(['audio'])
      expect(publisher.state.value).toBe('connected')
      openCamera.mockImplementation(openedCamera)
      await pass(41_000)
      expect(sent()).toEqual(['audio', 'video'])
      expect((microphone as FakeTrack).stop).not.toHaveBeenCalled()
      expect(openMicrophone).toHaveBeenCalledTimes(1)
      expect(light(publisher)).toBe('Streaming')
      expect(told().at(-1)).toBe('ready')
    })

    it.each(['prompt', 'granted'])('asks once for a camera that hangs in Safari (%s), and sends the picture when it is answered', async state => {
      const { publisher, room } = await begin(false, state)
      let answer!: () => void
      openCamera.mockImplementationOnce(() => new Promise<void>(resolve => { answer = resolve }).then(openedCamera as never))
      join(room)
      await pass(60_000)
      // The microphone is needed again while the question still waits.
      const [microphone] = room.trackPublications.keys()
      ;(microphone as FakeTrack).end()
      join(room)
      await pass(300_000)
      expect(sent()).toEqual(['audio'])
      expect(openMicrophone).toHaveBeenCalledTimes(2)
      expect(openCamera).toHaveBeenCalledTimes(1)
      expect(light(publisher)).toBe('Tap Allow')
      expect(new Set(told())).toEqual(new Set(['ask']))
      answer()
      await pass(1_000)
      expect(sent()).toEqual(['audio', 'video'])
      expect(light(publisher)).toBe('Streaming')
    })

    it.each([
      ['camera', 'prompt', 60_000], ['camera', 'granted', 60_000], ['camera', 'prompt', 5_000],
      ['microphone', 'prompt', 60_000], ['microphone', 'granted', 60_000], ['microphone', 'prompt', 5_000]
    ] as const)('forgets a %s that never answers (%s) after %i ms, once Monitor is switched off and on', async (which, state, after) => {
      const { publisher, room, settings } = await begin(false, state)
      ;(which === 'camera' ? openCamera : openMicrophone).mockImplementationOnce(never)
      join(room)
      await pass(after)
      expect(sent()).toEqual(which === 'camera' ? ['audio'] : [])
      await offAndOn(settings)
      expect(sent()).toEqual(['audio', 'video'])
      expect(publisher.asking.value).toBe(false)
      // Nothing of the old request comes back.
      await pass(60_000)
      expect(light(publisher)).toBe('Streaming')
      expect(publisher.error.value).toBeNull()
    })

    it.each([['camera', 60_000], ['camera', 5_000], ['microphone', 60_000], ['microphone', 5_000]] as const)(
      'forgets a %s that never answers after %i ms, once Allow is tapped', async (which, after) => {
        const { publisher, room } = await begin(false, 'prompt')
        ;(which === 'camera' ? openCamera : openMicrophone).mockImplementationOnce(never)
        join(room)
        await pass(after)
        const microphone = [...room.trackPublications.keys()][0] as FakeTrack | undefined
        void publisher.allowCapture()
        await pass(1_000)
        expect(sent()).toEqual(['audio', 'video'])
        expect(light(publisher)).toBe('Streaming')
        if (which === 'camera') expect(microphone!.stop).not.toHaveBeenCalled()
      })

    it('asks once more for each tap on Allow, not endlessly, when the camera hangs again', async () => {
      const { publisher, room } = await begin(false, 'prompt')
      openCamera.mockImplementation(never)
      join(room)
      await pass(60_000)
      for (let taps = 1; taps <= 3; taps++) {
        void publisher.allowCapture()
        await pass(300_000)
        expect(openCamera).toHaveBeenCalledTimes(1 + taps)
        expect(sent()).toEqual(['audio'])
        expect(light(publisher)).toBe('Tap Allow')
      }
      expect(openMicrophone).toHaveBeenCalledTimes(1)
    })

    it.each(['between two tries', 'while the camera still opens'])('does not ask again by itself when Allow is tapped %s and then refused', async when => {
      const { publisher, room } = await begin(false, 'prompt')
      openCamera.mockImplementation(when === 'between two tries' ? busy : never)
      join(room)
      await pass(when === 'between two tries' ? 20_000 : 5_000)
      const refusal = Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' })
      openCamera.mockClear().mockImplementation(() => Promise.reject(refusal))
      void publisher.allowCapture()
      await pass(300_000)
      // The tap itself, and the parent who is waiting.
      expect(openCamera.mock.calls.length).toBeLessThanOrEqual(2)
      expect(light(publisher)).toBe('Camera blocked')
      expect(told().at(-1)).toBe('camera-blocked')
      expect(sent()).toEqual(['audio'])
    })

    it('says it is only the camera, on both ends, and more once the microphone goes silent too', async () => {
      const { publisher, room } = await begin(false, 'granted')
      openCamera.mockImplementation(busy)
      join(room)
      await pass(WAITING_MS + 1_000)
      expect(light(publisher)).toBe('Camera failed')
      expect(told().at(-1)).toBe('camera')
      expect(room.localParticipant.setAttributes).toHaveBeenLastCalledWith({ capture: 'camera' })
      const [microphone] = room.trackPublications.keys()
      ;(microphone as unknown as { mediaStreamTrack: { muted: boolean } }).mediaStreamTrack.muted = true
      await pass(WAITING_MS * 4)
      expect(light(publisher)).toBe('Camera or microphone failed')
      expect(told().at(-1)).toBe('failed')
    })

    it('does not blame a microphone that works for an old request that fails late', async () => {
      const { publisher, room } = await begin(true, 'granted')
      let fail!: (cause: Error) => void
      openMicrophone.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject }))
      openCamera.mockImplementation(busy)
      join(room)
      await pass(20_000)
      expect(sent()).toEqual(['audio'])
      fail(Object.assign(new Error('In use'), { name: 'NotReadableError' }))
      await pass(5_000)
      expect(sent()).toEqual(['audio'])
      expect(publisher.state.value).toBe('connected')
      expect(light(publisher)).toBe('Camera failed')
    })

    it('leaves the microphone on when the camera is tried again while only the signalling is down', async () => {
      const { room } = await begin(true, 'granted')
      openCamera.mockImplementation(busy)
      join(room)
      await pass(1_500)
      const [microphone] = room.trackPublications.keys()
      // LiveKit's name for it. The sound still arrives.
      room.state = 'signalReconnecting'
      await pass(40_000)
      expect((microphone as FakeTrack).stop).not.toHaveBeenCalled()
      room.state = 'connected'
      room.emit('reconnected')
      openCamera.mockImplementation(openedCamera)
      await pass(41_000)
      expect(sent()).toEqual(['audio', 'video'])
      expect(openMicrophone).toHaveBeenCalledTimes(1)
    })

    it.each([
      ['the last parent leaves', false], ['the last parent leaves', true], ['Monitor is switched off', false], ['Monitor is switched off', true]
    ] as const)('leaves nothing on when %s while only the signalling is down (camera hanging: %s)', async (what, hanging) => {
      const { room, settings } = await begin(true, 'granted')
      if (hanging) openCamera.mockImplementation(never)
      join(room)
      await pass(1_500)
      const tracks = [...room.trackPublications.keys()] as FakeTrack[]
      expect(sent()).toEqual(hanging ? ['audio'] : ['audio', 'video'])
      room.state = 'signalReconnecting'
      await pass(3_000)
      if (what === 'Monitor is switched off') settings.value = { monitorEnabled: false }
      else {
        // Heard of only once the signalling is back.
        room.state = 'connected'
        room.remoteParticipants.clear()
        room.emit('reconnected')
      }
      await pass(11_000)
      for (const track of tracks) expect(track.stop).toHaveBeenCalled()
      const calls = [openCamera.mock.calls.length, openMicrophone.mock.calls.length]
      await pass(120_000)
      expect([openCamera.mock.calls.length, openMicrophone.mock.calls.length]).toEqual(calls)
    })

    it('sends a microphone that ended while the signalling was down, once it is back', async () => {
      const { publisher, room } = await begin(true, 'granted')
      join(room)
      await pass(1_000)
      const [microphone, camera] = [...room.trackPublications.keys()] as FakeTrack[]
      room.state = 'signalReconnecting'
      microphone.end()
      await pass(5_000)
      expect(camera.stop).not.toHaveBeenCalled()
      room.state = 'connected'
      room.emit('reconnected')
      await pass(1_000)
      expect(sent()).toEqual(['video', 'audio'])
      expect(light(publisher)).toBe('Streaming')
    })

    it('turns the microphone off, and stops trying the camera, once nobody is watching', async () => {
      const { room } = await begin(true, 'granted')
      openCamera.mockImplementation(never)
      join(room)
      await pass(30_000)
      const [microphone] = room.trackPublications.keys()
      room.remoteParticipants.clear()
      room.emit('leave')
      await pass(11_000)
      expect((microphone as FakeTrack).stop).toHaveBeenCalled()
      expect(sent()).toEqual([])
      const calls = openCamera.mock.calls.length
      await pass(300_000)
      expect(openCamera).toHaveBeenCalledTimes(calls)
    })
  })

  it('sends the camera chosen during a reconnect', async () => {
    const { publisher, room, tracks } = await watched()
    lose(room)
    await idle()
    await publisher.flipCamera()
    await vi.waitFor(() => expect(liveKit.FakeRoom.last).not.toBe(room))
    const fresh = liveKit.FakeRoom.last!
    await vi.waitFor(() => expect(fresh.state).toBe('connected'))
    join(fresh)
    await vi.waitFor(() => expect(fresh.trackPublications.size).toBe(2))
    expect(publisher.cameraFacing.value).toBe('environment')
    expect(liveKit.module.createLocalVideoTrack).toHaveBeenLastCalledWith(expect.objectContaining({ facingMode: 'environment' }))
    expect(room.unpublishedWhile).toEqual([])
    for (const track of tracks) expect(track.stop).toHaveBeenCalled()
  })
})

describe('what a phone asks to change, through LiveKit', () => {
  it('arrives as from the device in its token, and is answered to that phone alone', async () => {
    liveKit.FakeRoom.last = null
    const { publisher, room } = await mountNursery()
    const heard: [PhoneLine, unknown][] = []
    publisher.listenToPhones((line, message) => { heard.push([line, message]) })
    const from = { identity: `${phone}:video` }
    room.remoteParticipants.set(from.identity, from)
    const ask = encodeControl({ type: 'control', ask: 'state' })
    room.emit('data', ask, from, 0, 'another-topic')
    room.emit('data', ask, undefined, 0, CONTROL_TOPIC)
    expect(heard).toEqual([])
    room.emit('data', ask, from, 0, CONTROL_TOPIC)
    const [line, message] = heard[0]!
    expect(line).toMatchObject({ device: phone, id: from.identity })
    expect(message).toEqual({ type: 'control', ask: 'state' })
    expect(line.say({ type: 'control', refused: 'access' })).toBe(true)
    expect(room.localParticipant.publishData).toHaveBeenLastCalledWith(expect.anything(), { reliable: true, topic: CONTROL_TOPIC, destinationIdentities: [from.identity] })
    room.remoteParticipants.delete(from.identity)
    expect(line.say({ type: 'control', refused: 'access' })).toBe(false)
  })
})
