// @vitest-environment happy-dom
import { enableAutoUnmount, mount } from '@vue/test-utils'
import { defineComponent, nextTick, ref } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// A device stays on until every track made from it has stopped, as in a browser.
const hardware = vi.hoisted(() => {
  const opened: { kind: string; tracks: Set<unknown>; options: unknown }[] = []
  class FakeTrack extends EventTarget {
    readyState = 'live'
    muted = false
    constructor(readonly kind: string, readonly device: (typeof opened)[number]) {
      super()
      device.tracks.add(this)
    }
    clone() {
      const copy = new FakeTrack(this.kind, this.device)
      if (this.readyState === 'ended') copy.stop()
      return copy
    }
    stop() {
      this.readyState = 'ended'
      this.device.tracks.delete(this)
    }
    /** The system takes the device away: every track of it ends. */
    static fail(device: (typeof opened)[number]) {
      const all = [...device.tracks] as FakeTrack[]
      for (const track of all) track.stop()
      for (const track of all) track.dispatchEvent(new Event('ended'))
    }
  }
  const open = (kind: string, options?: unknown) => {
    const device = { kind, tracks: new Set<unknown>(), options }
    opened.push(device)
    return new FakeTrack(kind, device)
  }
  return { opened, open, FakeTrack, on: () => opened.filter(({ tracks }) => tracks.size > 0).map(({ kind }) => kind).sort() }
})

const liveKit = vi.hoisted(() => {
  class LocalTrack {
    listeners = new Map<string, () => void>()
    constructor(readonly mediaStreamTrack: InstanceType<typeof hardware.FakeTrack>, _constraints?: unknown, readonly isUserProvided = false) {
      mediaStreamTrack.addEventListener('ended', () => this.listeners.get('ended')?.())
    }
    on(event: string, listener: () => void) { this.listeners.set(event, listener) }
    stop() { this.mediaStreamTrack.stop() }
    restartTrack = vi.fn(async () => undefined)
  }
  class FakeRoom {
    static last: FakeRoom
    state = 'disconnected'
    handlers = new Map<string, (...args: unknown[]) => void>()
    remoteParticipants = new Map<string, object>()
    published = new Map<LocalTrack, { track: LocalTrack }>()
    localParticipant = {
      trackPublications: this.published,
      publishTrack: async (track: LocalTrack) => { this.published.set(track, { track }) },
      unpublishTrack: async (track: LocalTrack) => { track.stop(); this.published.delete(track) }
    }
    constructor() { FakeRoom.last = this }
    on(event: string, handler: (...args: unknown[]) => void) { this.handlers.set(event, handler); return this }
    emit(event: string, ...args: unknown[]) { this.handlers.get(event)?.(...args) }
    async connect() { this.state = 'connected' }
    // As LiveKit does: closing the room stops the tracks it was given.
    disconnect() {
      this.state = 'disconnected'
      for (const track of this.published.keys()) track.stop()
    }
  }
  return {
    FakeRoom,
    module: {
      LocalVideoTrack: LocalTrack,
      LocalAudioTrack: LocalTrack,
      Room: FakeRoom,
      RoomEvent: { ParticipantConnected: 'join', ParticipantDisconnected: 'leave', Reconnecting: 'reconnecting', Reconnected: 'reconnected', Disconnected: 'disconnected', LocalTrackUnpublished: 'unpublished', ConnectionStateChanged: 'state' },
      DisconnectReason: { CLIENT_INITIATED: 1 },
      Track: { Source: { Camera: 'camera', Microphone: 'microphone' } },
      TrackEvent: { Ended: 'ended', Restarted: 'restarted' },
      VideoPresets: { h720: { resolution: {} } },
      createLocalVideoTrack: vi.fn(async (options: unknown) => new LocalTrack(hardware.open('video', options))),
      createLocalAudioTrack: vi.fn(async (options: unknown) => new LocalTrack(hardware.open('audio', options)))
    }
  }
})
vi.mock('livekit-client', () => liveKit.module)
vi.mock('../utils/nativeMonitorAudio', () => ({ setNativeAudioMode: vi.fn(async () => undefined) }))
vi.mock('../composables/useMonitorCredential', () => ({
  useMonitorCredential: () => ({
    credential: ref({ deviceId: 'nursery', secret: 's', role: 'monitor', monitorId: 'm', householdId: 'h', displayName: 'Nursery' }),
    load: async () => undefined
  })
}))
const chosen = vi.hoisted(() => ({ camera: null as unknown as { value: string | null }, microphone: null as unknown as { value: string | null } }))
vi.mock('../composables/useMonitorDevices', () => ({
  useMonitorDevices: () => {
    chosen.camera = ref<string | null>(null)
    chosen.microphone = ref<string | null>(null)
    return { cameraId: chosen.camera, microphoneId: chosen.microphone, refresh: async () => undefined, selectCamera: vi.fn() }
  }
}))
const media = vi.hoisted(() => ({ direct: true as true | undefined }))
vi.mock('../utils/monitorApi', async original => ({
  ...await original<typeof import('../utils/monitorApi')>(),
  getMediaToken: vi.fn(async () => ({ token: 'jwt', wsUrl: 'wss://test', roomName: 'room', role: 'monitor', purpose: 'video', direct: media.direct }))
}))

import { useMonitorPublisher } from '../composables/useMonitorPublisher'
import { borrowForLiveKit, createNurseryCapture, UNMUTE_LIMIT_MS } from '../utils/nurseryCapture'

enableAutoUnmount(afterEach)
beforeEach(() => {
  hardware.opened.length = 0
  media.direct = true
})
afterEach(() => { vi.useRealTimers() })

const open = (kind: 'audio' | 'video') => vi.fn(async () => hardware.open(kind) as unknown as MediaStreamTrack)

describe('one owner for the camera and microphone', () => {
  it('opens a device once for several senders, and turns it off with the last', async () => {
    const capture = createNurseryCapture()
    const opening = open('video')
    const first = await capture.borrow('video', opening, vi.fn())
    const second = await capture.borrow('video', opening, vi.fn())
    expect(opening).toHaveBeenCalledTimes(1)
    expect(second.track).not.toBe(first.track)
    first.giveBack()
    first.giveBack()
    expect(second.track.readyState).toBe('live')
    expect(capture.inUse()).toBe(true)
    second.giveBack()
    expect(hardware.on()).toEqual([])
    expect(capture.inUse()).toBe(false)
  })

  it('keeps one device when two slow requests overlap', async () => {
    const capture = createNurseryCapture()
    const [first, second] = await Promise.all([capture.borrow('audio', open('audio'), vi.fn()), capture.borrow('audio', open('audio'), vi.fn())])
    expect(hardware.on()).toEqual(['audio'])
    first.giveBack()
    second.giveBack()
    expect(hardware.on()).toEqual([])
  })

  it('tells every sender once when the system ends the device, and opens it afresh', async () => {
    const capture = createNurseryCapture()
    const gone = [vi.fn(), vi.fn()]
    const copies = [await capture.borrow('audio', open('audio'), gone[0]), await capture.borrow('audio', open('audio'), gone[1])]
    hardware.FakeTrack.fail(hardware.opened[0])
    for (const told of gone) expect(told).toHaveBeenCalledTimes(1)
    const again = await capture.borrow('audio', open('audio'), vi.fn())
    expect(again.track.readyState).toBe('live')
    // Copies of the old device given back late don't end the new one.
    for (const copy of copies) copy.giveBack()
    expect(hardware.on()).toEqual(['audio'])
  })

  it('turns the device off for everyone, before telling anyone, when it is renewed', async () => {
    const capture = createNurseryCapture()
    let onWhenTold: string[] | null = null
    await capture.borrow('video', open('video'), () => { onWhenTold = hardware.on() })
    await capture.borrow('video', open('video'), vi.fn())
    capture.renew('video')
    expect(onWhenTold).toEqual([])
    expect(capture.inUse()).toBe(false)
  })

  it('lets a failed open be tried again', async () => {
    const capture = createNurseryCapture()
    await expect(capture.borrow('video', async () => { throw new Error('busy') }, vi.fn())).rejects.toThrow('busy')
    expect(capture.inUse()).toBe(false)
    expect((await capture.borrow('video', open('video'), vi.fn())).track.readyState).toBe('live')
  })

  it('opens a device again that stays silenced after the page was away', async () => {
    vi.useFakeTimers()
    const capture = createNurseryCapture()
    const gone = vi.fn()
    await capture.borrow('audio', open('audio'), gone)
    const [source] = [...hardware.opened[0].tracks] as { muted: boolean }[]
    source.muted = true
    document.dispatchEvent(new Event('visibilitychange'))
    source.muted = false
    vi.advanceTimersByTime(UNMUTE_LIMIT_MS)
    expect(gone).not.toHaveBeenCalled()
    source.muted = true
    document.dispatchEvent(new Event('visibilitychange'))
    vi.advanceTimersByTime(UNMUTE_LIMIT_MS)
    expect(gone).toHaveBeenCalledTimes(1)
  })

  it("gives LiveKit's copy back whoever stops it, and leaves nothing for LiveKit to reopen", async () => {
    const capture = createNurseryCapture()
    const track = await borrowForLiveKit(capture, 'video', () => liveKit.module.createLocalVideoTrack({}) as never, vi.fn())
    expect((track as { isUserProvided: boolean }).isUserProvided).toBe(true)
    const direct = await capture.borrow('video', open('video'), vi.fn())
    ;(track as { stop(): void }).stop()
    expect(direct.track.readyState).toBe('live')
    direct.giveBack()
    expect(hardware.on()).toEqual([])
  })
})

describe('the nursery with direct streaming on', () => {
  const phone = '7837fa47-f652-44dd-8347-9b94a192692a'
  const watched = async () => {
    const settings = ref({ monitorEnabled: true })
    let publisher!: ReturnType<typeof useMonitorPublisher>
    const wrapper = mount(defineComponent({ setup() { publisher = useMonitorPublisher(settings as never); return () => null } }))
    await vi.waitFor(() => expect(publisher.state.value).toBe('connected'))
    const room = liveKit.FakeRoom.last
    expect(hardware.on()).toEqual([])
    room.remoteParticipants.set(`${phone}:video`, {})
    room.emit('join')
    await vi.waitFor(() => expect(room.published.size).toBe(2))
    return { settings, wrapper, publisher, room }
  }
  const leave = (room: InstanceType<typeof liveKit.FakeRoom>) => {
    room.remoteParticipants.clear()
    room.emit('leave')
  }

  it('opens nothing until someone watches, sends copies, and turns both off after', async () => {
    const { room } = await watched()
    expect(hardware.on()).toEqual(['audio', 'video'])
    for (const track of room.published.keys()) expect(track.isUserProvided).toBe(true)
    leave(room)
    await vi.waitFor(() => expect(hardware.on()).toEqual([]))
  })

  it.each(['switched off', 'closed'])('turns both off at once when the monitor is %s', async how => {
    const { settings, wrapper } = await watched()
    if (how === 'closed') wrapper.unmount()
    else settings.value = { monitorEnabled: false }
    await vi.waitFor(() => expect(hardware.on()).toEqual([]))
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(hardware.on()).toEqual([])
    expect(hardware.opened).toHaveLength(2)
  })

  it.each(['camera', 'microphone'] as const)('sends the %s chosen while streaming, without opening it twice', async which => {
    const { room } = await watched()
    chosen[which].value = 'other'
    await nextTick()
    const kind = which === 'camera' ? 'video' : 'audio'
    await vi.waitFor(() => expect(hardware.opened.filter(device => device.kind === kind)).toHaveLength(2))
    await vi.waitFor(() => expect(room.published.size).toBe(2))
    expect(hardware.opened.filter(device => device.kind === kind).at(-1)!.options).toMatchObject({ deviceId: { exact: 'other' } })
    expect(hardware.on()).toEqual(['audio', 'video'])
    leave(room)
    await vi.waitFor(() => expect(hardware.on()).toEqual([]))
  })

  it('sends the other camera after a flip', async () => {
    const { publisher, room } = await watched()
    await publisher.flipCamera()
    expect(room.published.size).toBe(2)
    expect(hardware.on()).toEqual(['audio', 'video'])
    expect(hardware.opened.filter(({ kind }) => kind === 'video').at(-1)!.options).toMatchObject({ facingMode: 'environment' })
  })

  it('sends a fresh microphone when the system ends it', async () => {
    const { room } = await watched()
    const ended = hardware.opened.find(({ kind }) => kind === 'audio')!
    hardware.FakeTrack.fail(ended)
    await vi.waitFor(() => expect(hardware.opened.filter(({ kind }) => kind === 'audio')).toHaveLength(2))
    await vi.waitFor(() => expect(room.published.size).toBe(2))
    expect(hardware.on()).toEqual(['audio', 'video'])
  })

  it('lets LiveKit open and own them, as always, when it is off', async () => {
    media.direct = undefined
    const { room } = await watched()
    for (const track of room.published.keys()) expect(track.isUserProvided).toBe(false)
    leave(room)
    await vi.waitFor(() => expect(hardware.on()).toEqual([]))
  })
})
