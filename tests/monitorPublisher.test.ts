// @vitest-environment happy-dom
import { mount } from '@vue/test-utils'
import { defineComponent, ref } from 'vue'
import { beforeEach, describe, expect, it, vi } from 'vitest'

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
      end: () => listeners.get('ended')?.()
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
    localParticipant = { publishTrack: vi.fn(async () => undefined), unpublishTrack: vi.fn(async () => undefined), publishData: vi.fn(async (_data: Uint8Array, _options: unknown) => undefined), setAttributes: vi.fn(async (_attributes: Record<string, string>) => undefined) }
    connect = vi.fn(async () => { await roomGate.open; this.state = 'connected' })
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
      RoomEvent: { ParticipantConnected: 'join', ParticipantDisconnected: 'leave', Reconnecting: 'reconnecting', Reconnected: 'reconnected', Disconnected: 'disconnected', RoomMetadataChanged: 'metadata' },
      DisconnectReason: { CLIENT_INITIATED: 1 },
      Track: { Source: { Camera: 'camera', Microphone: 'microphone' } },
      TrackEvent: { Ended: 'ended' },
      VideoPresets: { h720: { resolution: {} } },
      createLocalVideoTrack: vi.fn(() => { created.video++; return later(track('video')) }),
      createLocalAudioTrack: vi.fn(() => { created.audio++; return later(track('audio')) })
    }
  }
})
vi.mock('livekit-client', () => liveKit.module)

const nursery = { deviceId: 'nursery', secret: 's', role: 'monitor', monitorId: 'm', householdId: 'h', displayName: 'Nursery' }
// The latest mount's own; publishers from earlier tests stay mounted.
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
  useMonitorDevices: () => (devices = { cameraId: ref(null), microphoneId: ref(null) }) && ({ ...devices, refresh: vi.fn(async () => undefined), selectCamera: vi.fn() })
}))
vi.mock('../utils/monitorApi', async original => ({
  ...await original<typeof import('../utils/monitorApi')>(),
  getMediaToken: vi.fn(async () => ({ token: 'jwt', wsUrl: 'wss://test', roomName: 'room', role: 'monitor', purpose: 'video' }))
}))

import { useMonitorPublisher, WAITING_MS } from '../composables/useMonitorPublisher'
import { forgetCaptureMemoryForTests } from '../utils/capturePermission'
import { getMediaToken, MonitorApiError } from '../utils/monitorApi'
import { nurseryStatus } from '../utils/nurseryStatus'

const phone = '7837fa47-f652-44dd-8347-9b94a192692a'
const settle = () => vi.waitFor(() => expect(liveKit.created.video + liveKit.created.audio).toBeGreaterThan(0))
const idle = () => new Promise(resolve => setTimeout(resolve, 60))

const mountNursery = async () => {
  let publisher!: ReturnType<typeof useMonitorPublisher>
  mount(defineComponent({
    setup() {
      publisher = useMonitorPublisher(ref({ monitorEnabled: true }) as never)
      return () => null
    }
  }))
  await vi.waitFor(() => expect(liveKit.FakeRoom.last?.state).toBe('connected'))
  return { publisher, room: liveKit.FakeRoom.last! }
}

/** What the light says. */
const light = (publisher: ReturnType<typeof useMonitorPublisher>): string => nurseryStatus({
  setUp: true, phones: 1, connection: publisher.state.value, viewerCount: publisher.viewerCount.value, publishing: publisher.publishing.value,
  capture: publisher.capture.value, asking: publisher.asking?.value, failed: publisher.failed?.value, error: publisher.error.value
}).title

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
    expect(light(publisher)).toBe('Camera or microphone blocked')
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
    expect(light(publisher)).toBe('Camera may not start')
  })

  it.each([
    ['camera', 'cameraId', 'createLocalVideoTrack'],
    ['microphone', 'microphoneId', 'createLocalAudioTrack']
  ] as const)('stops saying Streaming when changing the %s fails, and recovers with another', async (_kind, choice, create) => {
    const { publisher, room } = await mountNursery()
    const make = liveKit.module[create].getMockImplementation()!
    let track!: { restartTrack: ReturnType<typeof vi.fn> }
    liveKit.module[create].mockImplementationOnce(async () => (track = await make() as never) as never)
    room.remoteParticipants.set(phone, {})
    room.emit('join')
    await vi.waitFor(() => expect(light(publisher)).toBe('Streaming'))
    track.restartTrack.mockRejectedValueOnce(busy)
    devices[choice].value = 'broken'
    await vi.waitFor(() => expect(light(publisher)).toBe('Camera or microphone failed'))
    expect(publisher.publishing.value).toBe(false)
    expect(room.localParticipant.unpublishTrack).toHaveBeenCalledExactlyOnceWith(track)
    await vi.waitFor(() => expect(told(room)).toContain('failed'), { timeout: WAITING_MS + 1000 })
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
      expect(told(room)).toContain('blocked')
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
    liveKit.module.createLocalAudioTrack.mockRejectedValueOnce(Object.assign(new Error('In use'), { name: 'NotReadableError' }))
    vi.useFakeTimers()
    try {
      room.remoteParticipants.set(phone, {})
      room.emit('join')
      await vi.advanceTimersByTimeAsync(WAITING_MS + 100)
      expect(publisher.failed.value).toBe(true)
      expect(told(room)).toContain('failed')
      await publisher.allowCapture()
      await vi.advanceTimersByTimeAsync(100)
      expect(publisher.failed.value).toBe(false)
      expect(told(room).at(-1)).toBe('ready')
    } finally {
      vi.useRealTimers()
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
      await vi.advanceTimersByTimeAsync(WAITING_MS * 2 + 100)
      expect(publisher.publishing.value).toBe(false)
      expect(told(room)).toEqual(['ask', 'ask'])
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
    await vi.waitFor(() => expect(room.localParticipant.publishTrack).toHaveBeenCalledTimes(4))
    expect(liveKit.created).toEqual({ video: 2, audio: 2 })
    expect(modes).toEqual(['nursery'])
  })

  it('ends a camera flip with the record-capable audio session, never the playback one', async () => {
    const { publisher, room } = await mountNursery()
    room.remoteParticipants.set(`${phone}:video`, {})
    room.emit('join')
    await vi.waitFor(() => expect(room.localParticipant.publishTrack).toHaveBeenCalledTimes(2))
    modes.length = 0
    await publisher.flipCamera()
    // No playback-only switch in the middle of a restart.
    await vi.waitFor(() => expect(modes).toEqual(['nursery']))
    expect(liveKit.created).toEqual({ video: 2, audio: 2 })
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
      await vi.waitFor(() => expect(publisher.error.value).toBe('Permission denied'))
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
  const videoTracks = async () => Promise.all(
    (liveKit.module.createLocalVideoTrack as unknown as { mock: { results: { value: Promise<{ stop: ReturnType<typeof vi.fn> }> }[] } })
      .mock.results.map(result => result.value)
  )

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

  it('stops a camera that was still opening when switched off, without publishing it', async () => {
    const settings = ref({ monitorEnabled: true })
    const { publisher } = mountWith(settings)
    await vi.waitFor(() => expect(liveKit.FakeRoom.last?.state).toBe('connected'))
    const room = liveKit.FakeRoom.last!
    hold(liveKit.gate)
    room.remoteParticipants.set(`${phone}:video`, {})
    room.emit('join')
    await settle()

    settings.value = { monitorEnabled: false }
    await idle()
    liveKit.gate.release()
    await idle()

    const [camera] = await videoTracks()
    expect(camera.stop).toHaveBeenCalled()
    expect(room.localParticipant.publishTrack).not.toHaveBeenCalled()
    expect(liveKit.created.audio).toBe(0)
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

    const [camera] = await videoTracks()
    expect(camera.stop).toHaveBeenCalled()
    expect(publisher().state.value).toBe('disabled')
    expect(publisher().error.value).toBeNull()
  })

  it('stops a camera whose publish failed, and publishes a fresh one after the reconnect', async () => {
    const { publisher } = mountWith(ref({ monitorEnabled: true }))
    await vi.waitFor(() => expect(liveKit.FakeRoom.last?.state).toBe('connected'))
    const room = liveKit.FakeRoom.last!
    room.localParticipant.publishTrack.mockRejectedValueOnce(new Error('engine not connected'))
    room.remoteParticipants.set(`${phone}:video`, {})
    room.emit('join')
    await vi.waitFor(() => expect(publisher().state.value).toBe('error'))
    const [failed] = await videoTracks()
    expect(failed.stop).toHaveBeenCalled()

    room.emit('reconnected')
    await vi.waitFor(() => expect(room.localParticipant.publishTrack).toHaveBeenCalledTimes(3))
    expect(liveKit.created.video).toBe(2)
    expect(publisher().state.value).toBe('connected')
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

  it('stays put when its credential is saved again unchanged', async () => {
    const { publisher, room } = await mountNursery()
    credential.value = { ...nursery, displayName: 'Renamed' }
    await idle()
    expect(liveKit.FakeRoom.last).toBe(room)
    publisher.disconnect()
  })
})
