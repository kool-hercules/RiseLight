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
      })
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
      RoomEvent: { ParticipantConnected: 'join', ParticipantDisconnected: 'leave', Reconnecting: 'reconnecting', Reconnected: 'reconnected', Disconnected: 'disconnected', LocalTrackUnpublished: 'unpublished', ConnectionStateChanged: 'state' },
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
let credential = ref(nursery)
vi.mock('../composables/useMonitorCredential', () => ({
  useMonitorCredential: () => {
    credential = ref(nursery)
    return { credential, load: async () => undefined }
  }
}))
vi.mock('../composables/useMonitorDevices', () => ({
  useMonitorDevices: () => ({ cameraId: ref(null), microphoneId: ref(null), refresh: vi.fn(async () => undefined), selectCamera: vi.fn() })
}))
vi.mock('../utils/monitorApi', async original => ({
  ...await original<typeof import('../utils/monitorApi')>(),
  getMediaToken: vi.fn(async () => ({ token: 'jwt', wsUrl: 'wss://test', roomName: 'room', role: 'monitor', purpose: 'video' }))
}))

import { useMonitorPublisher } from '../composables/useMonitorPublisher'
import { getMediaToken, MonitorApiError } from '../utils/monitorApi'

// A publisher left mounted would go on retrying during the next test.
enableAutoUnmount(afterEach)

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

    it('turns the camera off while a prompt waits, asks once, and starts when it is answered', async () => {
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
      await vi.waitFor(() => expect(room.trackPublications.size).toBe(1))
      const [camera] = [...room.trackPublications.keys()] as FakeTrack[]
      await pass(11_000)
      expect(camera.stop).toHaveBeenCalled()
      expect(room.trackPublications.size).toBe(0)
      expect(publisher.state.value).toBe('error')
      join(room)
      await pass(300_000)
      expect(openMicrophone).toHaveBeenCalledTimes(1)
      expect(liveKit.created.video).toBe(1)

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
      await vi.waitFor(() => expect(room.trackPublications.size).toBe(1))
      await pass(11_000)
      expect(publisher.error.value).toBe('The camera or microphone did not open')

      refuse(Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' }))
      await pass(300_000)
      expect(publisher.state.value).toBe('error')
      expect(publisher.error.value).toBe('Permission denied')
      expect(openMicrophone).toHaveBeenCalledTimes(1)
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
