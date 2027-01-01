// @vitest-environment happy-dom
import { enableAutoUnmount, mount } from '@vue/test-utils'
import { defineComponent, nextTick, ref, watch } from 'vue'
import { generateKeyPairSync } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { describeAs, FakePeer, print } from './helpers/fakePeer'
import { signGrant } from './helpers/signGrant'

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
    applyConstraints = vi.fn(async (_constraints: MediaTrackConstraints) => undefined)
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
      publishData: async () => undefined,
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
// A phone streaming directly, which never gives its copies back by itself.
const directPhone = vi.hoisted(() => ({
  open: null as unknown as (kind: 'audio' | 'video', gone: () => void) => Promise<{ track: MediaStreamTrack; giveBack(): void }>,
  phones: null as unknown as { value: string[] }, complete: null as unknown as { value: boolean }, sound: null as unknown as { value: boolean }, tell: vi.fn(),
  start: vi.fn(), stop: vi.fn(), works: vi.fn(), recheck: vi.fn(), opened: vi.fn(),
  mayAskAgain: null as unknown as (kind: 'audio' | 'video') => Promise<boolean>,
  openMedia: async (gone: () => void) => {
    const video = await directPhone.open('video', gone)
    const audio = await directPhone.open('audio', gone)
    return { audio: audio.track, video: video.track, giveBack: () => { audio.giveBack(); video.giveBack() } }
  }
}))
vi.mock('../composables/useDirectStreams', () => ({
  useDirectStreams: (options: { openMedia: typeof directPhone.open; mayAskAgain: typeof directPhone.mayAskAgain }) => {
    directPhone.open = options.openMedia
    directPhone.mayAskAgain = options.mayAskAgain
    directPhone.phones = ref([])
    directPhone.complete = ref(false)
    directPhone.sound = ref(false)
    return { phones: directPhone.phones, complete: directPhone.complete, sound: directPhone.sound, tell: directPhone.tell, asking: vi.fn(), start: directPhone.start, stop: directPhone.stop, recheck: directPhone.recheck, online: vi.fn(), arrived: vi.fn(), lineOpen: () => false, say: () => false, captureWorks: directPhone.works, opened: directPhone.opened }
  }
}))
const silent = vi.hoisted(() => ({ now: false }))
vi.mock('../utils/silentSound', () => ({ isSilent: async () => silent.now }))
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
const media = vi.hoisted(() => ({ direct: true as true | undefined, nursery: undefined as { id: string; displayName: string } | undefined }))
vi.mock('../utils/monitorApi', async original => ({
  ...await original<typeof import('../utils/monitorApi')>(),
  getMediaToken: vi.fn(async () => ({ token: 'jwt', wsUrl: 'wss://test', roomName: 'room', role: 'monitor', purpose: 'video', direct: media.direct, nursery: media.nursery }))
}))

import { forgetCaptureMemoryForTests } from '../utils/capturePermission'
import { useMonitorPublisher } from '../composables/useMonitorPublisher'
import { setNativeAudioMode } from '../utils/nativeMonitorAudio'
import type { PhoneMessage } from '../utils/direct/messages'
import { createDirectNursery } from '../utils/direct/nursery'
import { borrowForLiveKit, createNurseryCapture, RESHAPE_LIMIT_MS, UNMUTE_LIMIT_MS, type CaptureKind } from '../utils/nurseryCapture'

enableAutoUnmount(afterEach)
beforeEach(() => {
  hardware.opened.length = 0
  localStorage.clear()
  forgetCaptureMemoryForTests()
  directPhone.tell.mockClear()
  media.direct = true
  media.nursery = undefined
  silent.now = false
  vi.mocked(setNativeAudioMode).mockClear()
})
afterEach(() => { vi.useRealTimers() })

type Opening = (kind: CaptureKind) => Promise<never>
const opened = (kind: CaptureKind) => (kind === 'video' ? liveKit.module.createLocalVideoTrack({}) : liveKit.module.createLocalAudioTrack({})) as Promise<never>
const owner = (open: Opening = opened, mayReopen = async (_kind: CaptureKind) => true) => {
  const [opening, allOff, silenced] = [vi.fn(async () => undefined), vi.fn(), vi.fn()]
  const asked = vi.fn(open)
  return { capture: createNurseryCapture({ open: asked, opening, mayReopen, silenced, allOff }), asked, opening, allOff, silenced }
}
/** Opens that wait to be let through, one by one. */
const slowly = () => {
  const waiting: (() => void)[] = []
  return { waiting, open: async (kind: CaptureKind) => { await new Promise<void>(resolve => { waiting.push(resolve) }); return opened(kind) } }
}

describe('one owner for the camera and microphone', () => {
  it('opens a device once for several senders, and turns it off with the last', async () => {
    const { capture, asked } = owner()
    const first = await capture.borrow('video', vi.fn())
    const second = await capture.borrow('video', vi.fn())
    expect(asked).toHaveBeenCalledTimes(1)
    expect(second.track).not.toBe(first.track)
    first.giveBack()
    first.giveBack()
    expect(second.track.readyState).toBe('live')
    expect(capture.inUse()).toBe(true)
    second.giveBack()
    expect(hardware.on()).toEqual([])
    expect(capture.inUse()).toBe(false)
  })

  it('opens it once for several senders asking together, at the start and after it ended', async () => {
    const { capture, asked } = owner()
    const again: Promise<unknown>[] = []
    const ask = () => capture.borrow('audio', () => { again.push(capture.borrow('audio', vi.fn())) })
    await Promise.all([ask(), ask(), ask()])
    expect(asked).toHaveBeenCalledTimes(1)
    hardware.FakeTrack.fail(hardware.opened[0])
    expect(again).toHaveLength(3)
    await Promise.all(again)
    expect(asked).toHaveBeenCalledTimes(2)
    capture.renew('audio')
    expect(hardware.on()).toEqual([])
  })

  it('tells every sender once when the system ends the device, and opens it afresh', async () => {
    const { capture } = owner()
    const gone = [vi.fn(), vi.fn()]
    const copies = [await capture.borrow('audio', gone[0]), await capture.borrow('audio', gone[1])]
    hardware.FakeTrack.fail(hardware.opened[0])
    for (const told of gone) expect(told).toHaveBeenCalledTimes(1)
    const again = await capture.borrow('audio', vi.fn())
    expect(again.track.readyState).toBe('live')
    // Copies of the old device given back late don't end the new one.
    for (const copy of copies) copy.giveBack()
    expect(hardware.on()).toEqual(['audio'])
  })

  it('tells only the sender whose own copy ended', async () => {
    const { capture, asked } = owner()
    const gone = [vi.fn(), vi.fn()]
    const [first] = [await capture.borrow('audio', gone[0]), await capture.borrow('audio', gone[1])]
    first.track.stop()
    first.track.dispatchEvent(new Event('ended'))
    expect(gone.map(told => told.mock.calls.length)).toEqual([1, 0])
    await capture.borrow('audio', vi.fn())
    expect(asked).toHaveBeenCalledTimes(1)
  })

  it('turns the device off for everyone, before telling anyone, when it is renewed', async () => {
    const { capture } = owner()
    let onWhenTold: string[] | null = null
    await capture.borrow('video', () => { onWhenTold = hardware.on() })
    await capture.borrow('video', vi.fn())
    capture.renew('video')
    expect(onWhenTold).toEqual([])
    expect(capture.inUse()).toBe(false)
  })

  it('sets the camera back once a copy that changed it is given back, unless it turns off', async () => {
    const { capture } = owner()
    const [changed, other] = [await capture.borrow('video', vi.fn()), await capture.borrow('video', vi.fn())]
    const [source] = hardware.opened[0].tracks as Set<InstanceType<typeof hardware.FakeTrack>>
    const large = { width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 5, max: 5 } }
    await changed.shape!({ width: 1920, height: 1080, frameRate: 5 })
    expect(changed.track.applyConstraints).toHaveBeenLastCalledWith(large)
    expect(source.applyConstraints).not.toHaveBeenCalled()
    changed.giveBack()
    expect(source.applyConstraints).toHaveBeenCalledExactlyOnceWith({ width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 15, max: 15 } })
    // Too late: it is not this one's camera any more.
    await changed.shape!({ width: 1920, height: 1080, frameRate: 5 })
    expect(changed.track.applyConstraints).toHaveBeenCalledTimes(1)
    await other.shape!({ width: 1920, height: 1080, frameRate: 15 })
    other.giveBack()
    expect(source.applyConstraints).toHaveBeenCalledTimes(1)
    expect(hardware.on()).toEqual([])
  })

  it('sets a camera that a call has taken back once it is given back, and opens nothing afresh', async () => {
    const { capture } = owner()
    const gone = vi.fn()
    const [changed] = [await capture.borrow('video', vi.fn()), await capture.borrow('video', gone)]
    const [source] = hardware.opened[0].tracks as Set<InstanceType<typeof hardware.FakeTrack>>
    await changed.shape!({ width: 1280, height: 720, frameRate: 5 })
    source.muted = true
    source.applyConstraints.mockRejectedValueOnce(new Error('no answer'))
    changed.giveBack()
    await vi.waitFor(() => expect(source.applyConstraints).toHaveBeenCalledOnce())
    await new Promise(resolve => setTimeout(resolve))
    expect(gone).not.toHaveBeenCalled()
    source.muted = false
    source.dispatchEvent(new Event('unmute'))
    expect(source.applyConstraints).toHaveBeenCalledTimes(2)
  })

  it('doesn’t wait for ever for a camera that never answers a change, and says when each is over', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const reshaped = vi.fn()
    const capture = createNurseryCapture({ open: opened, mayReopen: async () => true, reshaped })
    const gone = vi.fn()
    const [changed] = [await capture.borrow('video', vi.fn()), await capture.borrow('video', gone)]
    expect(changed.others!()).toBe(1)
    await changed.shape!({ width: 1920, height: 1080, frameRate: 15 })
    expect(reshaped).toHaveBeenCalledOnce()
    const track = changed.track as unknown as InstanceType<typeof hardware.FakeTrack>
    track.applyConstraints.mockReturnValueOnce(new Promise(() => undefined))
    const refused = expect(changed.shape!({ width: 1280, height: 720, frameRate: 15 })).rejects.toThrow()
    await vi.advanceTimersByTimeAsync(RESHAPE_LIMIT_MS)
    await refused
    expect(reshaped).toHaveBeenCalledTimes(2)
    // Opened afresh for everyone: nobody else would notice that it stands still.
    await changed.reopen!()
    expect(gone).toHaveBeenCalledExactlyOnceWith(true)
    expect(hardware.on()).toEqual([])
    vi.useRealTimers()
  })

  it('throws away a camera that was still opening when another was chosen', async () => {
    const { waiting, open } = slowly()
    const { capture, asked } = owner(open)
    const borrowed = [capture.borrow('video', vi.fn()), capture.borrow('video', vi.fn())]
    await vi.waitFor(() => expect(waiting).toHaveLength(1))
    capture.renew('video')
    waiting[0]()
    await vi.waitFor(() => expect(waiting).toHaveLength(2))
    // Off before the next is asked for: Safari won't have two.
    expect(hardware.on()).toEqual([])
    waiting[1]()
    await Promise.all(borrowed)
    expect(asked).toHaveBeenCalledTimes(2)
    expect([...hardware.opened[0].tracks]).toEqual([])
    expect(hardware.on()).toEqual(['video'])
  })

  it('closes everything at once, whoever has a copy, and tells nobody', async () => {
    const { capture } = owner()
    const gone = vi.fn()
    const copy = await capture.borrow('video', gone)
    await capture.borrow('audio', gone)
    capture.closeAll()
    expect(hardware.on()).toEqual([])
    expect(copy.track.readyState).toBe('ended')
    expect(gone).not.toHaveBeenCalled()
  })

  it('refuses what was still opening when everything closed, and leaves it off', async () => {
    const { waiting, open } = slowly()
    const { capture } = owner(open)
    const refused = expect(capture.borrow('video', vi.fn())).rejects.toThrow('Monitoring is off')
    await vi.waitFor(() => expect(waiting).toHaveLength(1))
    capture.closeAll()
    await refused
    // Switched on again before the old request is answered.
    const next = capture.borrow('video', vi.fn())
    await vi.waitFor(() => expect(waiting).toHaveLength(2))
    waiting[0]()
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(hardware.on()).toEqual([])
    waiting[1]()
    expect((await next).track.readyState).toBe('live')
    capture.closeAll()
    expect(hardware.on()).toEqual([])
  })

  it('lets a failed open be tried again', async () => {
    let busy = true
    const { capture } = owner(async kind => { if (busy) throw new Error('busy'); return opened(kind) })
    await expect(capture.borrow('video', vi.fn())).rejects.toThrow('busy')
    expect(capture.inUse()).toBe(false)
    busy = false
    expect((await capture.borrow('video', vi.fn())).track.readyState).toBe('live')
  })

  it('says when it starts opening and when all is off, but not while a device is replaced', async () => {
    vi.useFakeTimers()
    const { capture, opening, allOff } = owner()
    let copy = await capture.borrow('video', vi.fn())
    expect(opening).toHaveBeenCalledTimes(1)
    capture.renew('video')
    await vi.advanceTimersByTimeAsync(100)
    copy = await capture.borrow('video', vi.fn())
    await vi.advanceTimersByTimeAsync(5_000)
    expect(allOff).not.toHaveBeenCalled()
    copy.giveBack()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(allOff).toHaveBeenCalledTimes(1)
  })

  it.each(['mute', 'unmute', 'visibilitychange'])('looks after a %s, and opens again what stays silenced', async event => {
    vi.useFakeTimers()
    const { capture } = owner()
    const gone = vi.fn()
    await capture.borrow('audio', gone)
    const [source] = [...hardware.opened[0].tracks] as (EventTarget & { muted: boolean })[]
    const tell = () => (event === 'visibilitychange' ? document : source).dispatchEvent(new Event(event))
    source.muted = true
    tell()
    source.muted = false
    await vi.advanceTimersByTimeAsync(UNMUTE_LIMIT_MS)
    expect(gone).not.toHaveBeenCalled()
    source.muted = true
    tell()
    await vi.advanceTimersByTimeAsync(UNMUTE_LIMIT_MS)
    expect(gone).toHaveBeenCalledTimes(1)
  })

  it('opens a microphone again that gives nothing at all, less and less often while that changes nothing', async () => {
    vi.useFakeTimers()
    const { capture, asked } = owner()
    const keep = (): void => { void capture.borrow('audio', keep) }
    keep()
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(asked).toHaveBeenCalledTimes(1)
    silent.now = true
    await vi.advanceTimersByTimeAsync(60_000)
    expect(asked).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(60 * 60_000)
    expect(asked.mock.calls.length).toBeLessThan(15)
    capture.closeAll()
  })

  it.each(['muted', 'silent'])('never asks for a %s microphone again where the browser could ask, but keeps it and says so', async how => {
    vi.useFakeTimers()
    let sure = false
    const { capture, asked, silenced } = owner(opened, async () => sure)
    const gone = vi.fn()
    const copy = await capture.borrow('audio', gone)
    const [source] = [...hardware.opened[0].tracks] as (EventTarget & { muted: boolean })[]
    const quiet = (now: boolean) => {
      if (how === 'silent') silent.now = now
      else { source.muted = now; source.dispatchEvent(new Event(now ? 'mute' : 'unmute')) }
    }
    quiet(true)
    await vi.advanceTimersByTimeAsync(30 * 60_000)
    expect(asked).toHaveBeenCalledTimes(1)
    expect(gone).not.toHaveBeenCalled()
    expect(copy.track.readyState).toBe('live')
    expect(silenced.mock.calls).toEqual([['audio', true]])
    // The call ends and the system gives it back.
    quiet(false)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(silenced).toHaveBeenLastCalledWith('audio', false)
    // Where it is sure not to ask, it does open it again.
    sure = true
    quiet(true)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(gone).toHaveBeenCalledTimes(1)
    capture.closeAll()
  })

  it("gives LiveKit's copy back whoever stops it, and leaves nothing for LiveKit to reopen", async () => {
    const { capture } = owner()
    const track = await borrowForLiveKit(capture, 'video', vi.fn())
    expect((track as unknown as { isUserProvided: boolean }).isUserProvided).toBe(true)
    const direct = await capture.borrow('video', vi.fn())
    track.stop()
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

  it('sends LiveKit and a direct phone the same camera and microphone', async () => {
    const { room } = await watched()
    const direct = await directPhone.openMedia(vi.fn())
    expect(hardware.opened).toHaveLength(2)
    leave(room)
    await vi.waitFor(() => expect(room.published.size).toBe(0))
    expect([direct.audio.readyState, direct.video.readyState]).toEqual(['live', 'live'])
    direct.giveBack()
    expect(hardware.on()).toEqual([])
  })

  it.each(['switched off', 'closed'])('turns both off at once when the monitor is %s while a direct phone holds them', async how => {
    const { settings, wrapper, room } = await watched()
    await directPhone.openMedia(vi.fn())
    leave(room)
    if (how === 'closed') wrapper.unmount()
    else settings.value = { monitorEnabled: false }
    await nextTick()
    expect(hardware.on()).toEqual([])
    await expect(directPhone.openMedia(vi.fn())).rejects.toThrow('Monitoring is off')
    expect(hardware.on()).toEqual([])
  })

  it('opens the other camera once for LiveKit and a direct phone after a flip', async () => {
    const { publisher, room } = await watched()
    const again: Promise<unknown>[] = []
    await directPhone.openMedia(() => { again.push(directPhone.openMedia(vi.fn())) })
    await publisher.flipCamera()
    expect(again).toHaveLength(1)
    await Promise.all(again)
    const cameras = hardware.opened.filter(({ kind }) => kind === 'video')
    expect(cameras).toHaveLength(2)
    expect(cameras[1].options).toMatchObject({ facingMode: 'environment' })
    expect(room.published.size).toBe(2)
    expect(hardware.on()).toEqual(['audio', 'video'])
  })

  it("keeps the iPad's sound session for a direct phone alone, and lets it go after", async () => {
    const { room } = await watched()
    const direct = await directPhone.openMedia(vi.fn())
    // Nurseries of earlier tests say they are off a moment after closing.
    await new Promise(resolve => setTimeout(resolve, 700))
    vi.mocked(setNativeAudioMode).mockClear()
    leave(room)
    await vi.waitFor(() => expect(room.published.size).toBe(0))
    await new Promise(resolve => setTimeout(resolve, 700))
    expect(setNativeAudioMode).not.toHaveBeenCalledWith('light')
    direct.giveBack()
    await vi.waitFor(() => expect(setNativeAudioMode).toHaveBeenLastCalledWith('light'))
    await directPhone.openMedia(vi.fn())
    expect(setNativeAudioMode).toHaveBeenLastCalledWith('nursery')
  })

  it('closes shared copies, and lets LiveKit open its own, once the family has it no more', async () => {
    const { publisher, room } = await watched()
    await directPhone.openMedia(vi.fn())
    media.direct = undefined
    await publisher.connect()
    expect(hardware.on()).toEqual([])
    const next = liveKit.FakeRoom.last
    expect(next).not.toBe(room)
    next.remoteParticipants.set(`${phone}:video`, {})
    next.emit('join')
    await vi.waitFor(() => expect(next.published.size).toBe(2))
    for (const track of next.published.keys()) expect(track.isUserProvided).toBe(false)
  })

  /** The camera fails from now on; returns what mends it. */
  const breakCamera = () => {
    const works = liveKit.module.createLocalVideoTrack.getMockImplementation()!
    liveKit.module.createLocalVideoTrack.mockImplementation(async () => { throw new Error('busy') })
    return () => { liveKit.module.createLocalVideoTrack.mockImplementation(works) }
  }
  const kinds = (room: InstanceType<typeof liveKit.FakeRoom>) => Array.from(room.published.keys(), track => track.mediaStreamTrack.kind).sort()

  it('keeps sending the sound, from the same microphone, through trouble with the camera', async () => {
    const { publisher, room } = await watched()
    const gone = vi.fn()
    const direct = await directPhone.open('audio', gone)
    directPhone.works.mockClear()
    const mend = breakCamera()
    try {
      hardware.FakeTrack.fail(hardware.opened.find(({ kind }) => kind === 'video')!)
      await vi.waitFor(() => expect(publisher.error.value).toBe('Sound only: busy'))
      expect(kinds(room)).toEqual(['audio'])
      expect(hardware.on()).toEqual(['audio'])
      expect(publisher.state.value).toBe('connected')
      expect(gone).not.toHaveBeenCalled()
      expect(direct.track.readyState).toBe('live')
      expect(directPhone.works).not.toHaveBeenCalledWith(false)
    } finally { mend() }
    await vi.waitFor(() => expect(kinds(room)).toEqual(['audio', 'video']), 4_000)
    expect(publisher.error.value).toBeNull()
    expect(hardware.opened.filter(({ kind }) => kind === 'audio')).toHaveLength(1)
  })

  it('sends the sound alone to a parent who joins while the camera will not open', async () => {
    const mend = breakCamera()
    try {
      const settings = ref({ monitorEnabled: true })
      let publisher!: ReturnType<typeof useMonitorPublisher>
      mount(defineComponent({ setup() { publisher = useMonitorPublisher(settings as never); return () => null } }))
      await vi.waitFor(() => expect(publisher.state.value).toBe('connected'))
      const room = liveKit.FakeRoom.last
      room.remoteParticipants.set(`${phone}:video`, {})
      room.emit('join')
      await vi.waitFor(() => expect(kinds(room)).toEqual(['audio']))
      await vi.waitFor(() => expect(publisher.error.value).toBe('Sound only: busy'))
      expect(publisher.state.value).toBe('connected')
    } finally { mend() }
  })

  it('ends direct streaming once our server says it is off for the family, or the monitor is switched off', async () => {
    media.nursery = { id: 'maya', displayName: 'Maya' }
    const { settings, publisher } = await watched()
    expect(directPhone.start).toHaveBeenLastCalledWith(expect.objectContaining({ deviceId: 'nursery' }), 'maya', { direct: true, idle: false })
    directPhone.stop.mockClear()
    directPhone.start.mockClear()
    media.direct = undefined
    await publisher.connect()
    expect(directPhone.stop).toHaveBeenCalledTimes(1)
    expect(directPhone.start).not.toHaveBeenCalled()
    settings.value = { monitorEnabled: false }
    await nextTick()
    expect(directPhone.stop).toHaveBeenCalledTimes(2)
  })

  it('gives a direct phone nothing when the monitor is switched off as it gets the microphone', async () => {
    const { settings } = await watched()
    const clone = hardware.FakeTrack.prototype.clone
    const cloning = vi.spyOn(hardware.FakeTrack.prototype, 'clone').mockImplementationOnce(function (this: InstanceType<typeof hardware.FakeTrack>) {
      settings.value.monitorEnabled = false
      return clone.call(this)
    })
    try {
      await expect(directPhone.open('audio', vi.fn())).rejects.toThrow('Monitoring is off')
      expect(hardware.on()).toEqual([])
    } finally { cloning.mockRestore() }
  })

  it.each(['opened', 'was sent'])('turns the microphone off, and never opens the camera, when everyone leaves just after it %s', async when => {
    const { room } = await watched()
    leave(room)
    await vi.waitFor(() => expect(hardware.on()).toEqual([]))
    hardware.opened.length = 0
    const publish = room.localParticipant.publishTrack
    const publishing = vi.fn(async (track: Parameters<typeof publish>[0]) => {
      await publish(track)
      if (when === 'was sent') leave(room)
    })
    room.localParticipant.publishTrack = publishing
    const works = liveKit.module.createLocalAudioTrack.getMockImplementation()!
    if (when === 'opened') {
      liveKit.module.createLocalAudioTrack.mockImplementationOnce(async options => {
        const track = await works(options)
        leave(room)
        return track
      })
    }
    room.remoteParticipants.set(`${phone}:video`, {})
    room.emit('join')
    await vi.waitFor(() => expect(hardware.opened).toHaveLength(1))
    await vi.waitFor(() => expect(hardware.on()).toEqual([]))
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(hardware.opened.map(({ kind }) => kind)).toEqual(['audio'])
    expect(publishing).toHaveBeenCalledTimes(when === 'opened' ? 0 : 1)
    expect(room.published.size).toBe(0)
  })

  it('sends the sound while a prompt for the camera waits', async () => {
    vi.useFakeTimers()
    const works = liveKit.module.createLocalVideoTrack.getMockImplementation()!
    liveKit.module.createLocalVideoTrack.mockImplementation(() => new Promise<never>(() => undefined))
    vi.stubGlobal('navigator', Object.create(navigator, { userAgent: { value: navigator.userAgent }, permissions: { value: { query: async ({ name }: { name: string }) => ({ state: name === 'camera' ? 'prompt' : 'granted' }) } } }))
    try {
      mount(defineComponent({ setup() { useMonitorPublisher(ref({ monitorEnabled: true }) as never); return () => null } }))
      await vi.advanceTimersByTimeAsync(100)
      const room = liveKit.FakeRoom.last
      room.remoteParticipants.set(`${phone}:video`, {})
      room.emit('join')
      await vi.advanceTimersByTimeAsync(11_000)
      expect(kinds(room)).toEqual(['audio'])
      // The microphone is needed again while the prompt still waits.
      hardware.FakeTrack.fail(hardware.opened.find(({ kind }) => kind === 'audio')!)
      await vi.advanceTimersByTimeAsync(1_000)
      expect(kinds(room)).toEqual(['audio'])
      expect(hardware.opened.filter(({ kind }) => kind === 'audio')).toHaveLength(2)
      const direct = await directPhone.open('audio', vi.fn())
      expect(direct.track.readyState).toBe('live')
    } finally {
      liveKit.module.createLocalVideoTrack.mockImplementation(works)
      vi.unstubAllGlobals()
    }
  })

  it('asks who may still watch when LiveKit closes the room or reconnects', async () => {
    const { room } = await watched()
    directPhone.recheck.mockClear()
    room.emit('reconnecting')
    expect(directPhone.recheck).toHaveBeenCalledTimes(1)
    room.emit('disconnected', 2)
    expect(directPhone.recheck).toHaveBeenCalledTimes(2)
  })

  it.each(['signalReconnecting', 'reconnecting', 'disconnected'])('opens both for a direct phone while the LiveKit room is %s, and keeps them there', async state => {
    const { room } = await idle()
    room.remoteParticipants.set(`${phone}:video`, {})
    room.state = state
    room.emit('join')
    const direct = await directPhone.openMedia(vi.fn())
    expect([direct.audio.readyState, direct.video.readyState]).toEqual(['live', 'live'])
    // A phone that comes or goes in the room meanwhile changes nothing for it.
    leave(room)
    room.emit('join')
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(hardware.on()).toEqual(['audio', 'video'])
    expect(hardware.opened).toHaveLength(2)
    direct.giveBack()
    expect(hardware.on()).toEqual([])
  })

  it('keeps what both paths send while only the signalling is down, and turns it off when everyone leaves meanwhile', async () => {
    const { room } = await watched()
    const direct = await directPhone.openMedia(vi.fn())
    room.state = 'signalReconnecting'
    room.emit('join')
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(room.published.size).toBe(2)
    for (const track of room.published.keys()) expect(track.mediaStreamTrack.readyState).toBe('live')
    leave(room)
    await vi.waitFor(() => expect(room.published.size).toBe(0))
    expect([direct.audio.readyState, direct.video.readyState]).toEqual(['live', 'live'])
    direct.giveBack()
    expect(hardware.on()).toEqual([])
  })

  it('lets LiveKit open and own them, as always, when it is off', async () => {
    media.direct = undefined
    const { room } = await watched()
    for (const track of room.published.keys()) expect(track.isUserProvided).toBe(false)
    leave(room)
    await vi.waitFor(() => expect(hardware.on()).toEqual([]))
  })

  // What this device remembers about the permission (utils/capturePermission.ts).
  const memory = () => JSON.parse(localStorage.getItem('riselight-capture-v1') ?? '{}') as { allowed?: boolean; open?: boolean; closedAt?: number | null }
  const watchDirectly = async () => [await directPhone.open('video', vi.fn()), await directPhone.open('audio', vi.fn())]
  const idle = async () => {
    const settings = ref({ monitorEnabled: true })
    let publisher!: ReturnType<typeof useMonitorPublisher>
    mount(defineComponent({ setup() { publisher = useMonitorPublisher(settings as never); return () => null } }))
    await vi.waitFor(() => expect(publisher.state.value).toBe('connected'))
    return { publisher, room: liveKit.FakeRoom.last }
  }

  it('does not take a running device for a fresh permission', async () => {
    const { publisher, room } = await idle()
    await watchDirectly()
    localStorage.clear()
    forgetCaptureMemoryForTests()
    room.remoteParticipants.set(`${phone}:video`, {})
    room.emit('join')
    await vi.waitFor(() => expect(publisher.publishing.value).toBe(true))
    expect(hardware.opened).toHaveLength(2)
    expect(memory().allowed).not.toBe(true)
  })

  it('counts the devices as closed only when the last phone has gone, however it watched', async () => {
    const { publisher, room } = await watched()
    const copies = await watchDirectly()
    expect(memory()).toMatchObject({ allowed: true, open: true })
    leave(room)
    await vi.waitFor(() => expect(publisher.publishing.value).toBe(false))
    expect(hardware.on()).toEqual(['audio', 'video'])
    expect(memory().open).toBe(true)
    for (const copy of copies) copy.giveBack()
    expect(hardware.on()).toEqual([])
    await vi.waitFor(() => expect(memory().open).toBe(false))
    expect(memory().closedAt).toEqual(expect.any(Number))
  })

  it('opens no second device when Allow is tapped while a phone watches directly', async () => {
    const { publisher } = await idle()
    await watchDirectly()
    await publisher.allowCapture()
    expect(publisher.error.value).toBeNull()
    expect(hardware.opened).toHaveLength(2)
    expect(hardware.on()).toEqual(['audio', 'video'])
  })

  it.each(['camera', 'microphone'] as const)('changes a shared %s through its owner, and calls nothing broken meanwhile', async which => {
    const { publisher, room } = await watched()
    const before = [...room.published.keys()]
    const failures: boolean[] = []
    const stop = watch(publisher.failed, value => failures.push(value), { flush: 'sync' })
    chosen[which].value = 'other'
    await vi.waitFor(() => expect(hardware.opened.length).toBeGreaterThan(2))
    await vi.waitFor(() => expect(publisher.publishing.value).toBe(true))
    stop()
    for (const track of before) expect(track.restartTrack).not.toHaveBeenCalled()
    expect(failures).toEqual([])
  })

  it('says a refused camera needs permission, not that it is broken', async () => {
    const { publisher, room } = await idle()
    liveKit.module.createLocalVideoTrack.mockRejectedValueOnce(Object.assign(new Error('denied'), { name: 'NotAllowedError' }))
    room.remoteParticipants.set(`${phone}:video`, {})
    room.emit('join')
    await vi.waitFor(() => expect(publisher.capture.value).toBe('blocked'))
    expect(publisher.failed.value).toBe(false)
    // The microphone is still wanted: the room is heard.
    expect(hardware.on()).toEqual(['audio'])
  })

  it('keeps the picture and tells phones when a call silences the microphone and the browser could ask', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('navigator', Object.create(navigator, { userAgent: { value: navigator.userAgent }, permissions: { value: { query: async () => ({ state: 'prompt' }) } } }))
    try {
      let publisher!: ReturnType<typeof useMonitorPublisher>
      mount(defineComponent({ setup() { publisher = useMonitorPublisher(ref({ monitorEnabled: true }) as never); return () => null } }))
      await vi.advanceTimersByTimeAsync(100)
      const room = liveKit.FakeRoom.last
      room.remoteParticipants.set(`${phone}:video`, {})
      room.emit('join')
      await vi.advanceTimersByTimeAsync(1_000)
      expect(hardware.opened).toHaveLength(2)
      silent.now = true
      await vi.advanceTimersByTimeAsync(3 * 60_000)
      expect(hardware.opened).toHaveLength(2)
      expect(hardware.on()).toEqual(['audio', 'video'])
      expect(publisher.failed.value).toBe(true)
      expect(publisher.cameraOnly.value).toBe(false)
      expect(directPhone.tell).toHaveBeenLastCalledWith('failed')
      // Somebody taps Try: now it may ask.
      silent.now = false
      const allowed = publisher.allowCapture()
      await vi.advanceTimersByTimeAsync(2_000)
      await allowed
      expect(hardware.opened.filter(({ kind }) => kind === 'audio').length).toBeGreaterThan(1)
      expect(publisher.failed.value).toBe(false)
    } finally {
      vi.useRealTimers()
      vi.unstubAllGlobals()
    }
  })

  it.each(['a phone in LiveKit', 'Try'])('remembers a silenced microphone after everyone leaves, until %s finds it working', async how => {
    vi.useFakeTimers()
    vi.stubGlobal('navigator', Object.create(navigator, { userAgent: { value: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/143.0 Safari/537.36' }, permissions: { value: { query: async () => ({ state: 'prompt' }) } } }))
    try {
      let publisher!: ReturnType<typeof useMonitorPublisher>
      mount(defineComponent({ setup() { publisher = useMonitorPublisher(ref({ monitorEnabled: true }) as never); return () => null } }))
      await vi.advanceTimersByTimeAsync(100)
      const room = liveKit.FakeRoom.last
      const join = () => { room.remoteParticipants.set(`${phone}:video`, {}); room.emit('join') }
      join()
      await vi.advanceTimersByTimeAsync(100)
      silent.now = true
      await vi.advanceTimersByTimeAsync(61_000)
      expect(publisher.failed.value).toBe(true)
      leave(room)
      await vi.advanceTimersByTimeAsync(10 * 60_000)
      expect(hardware.on()).toEqual([])
      expect(publisher.failed.value).toBe(true)
      // Still silent for whoever comes next, or taps Try.
      await publisher.allowCapture()
      expect(publisher.failed.value).toBe(true)
      silent.now = false
      if (how === 'Try') await publisher.allowCapture()
      else join()
      await vi.advanceTimersByTimeAsync(5_000)
      expect(publisher.failed.value).toBe(false)
      // And it is noticed the next time, too.
      if (how === 'Try') join()
      await vi.advanceTimersByTimeAsync(1_000)
      silent.now = true
      await vi.advanceTimersByTimeAsync(61_000)
      expect(publisher.failed.value).toBe(true)
    } finally {
      vi.useRealTimers()
      vi.unstubAllGlobals()
    }
  })

  // LiveKit alone: its tracks are its own, and nobody else looks after them.
  describe('a microphone that gives nothing, for a family on LiveKit alone', () => {
    const start = async (permission: 'granted' | 'prompt', direct?: true) => {
      media.direct = direct
      vi.useFakeTimers()
      vi.stubGlobal('navigator', Object.create(navigator, { userAgent: { value: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/143.0 Safari/537.36' }, permissions: { value: { query: async () => ({ state: permission }) } } }))
      let publisher!: ReturnType<typeof useMonitorPublisher>
      mount(defineComponent({ setup() { publisher = useMonitorPublisher(ref({ monitorEnabled: true }) as never); return () => null } }))
      await vi.advanceTimersByTimeAsync(100)
      const room = liveKit.FakeRoom.last
      room.remoteParticipants.set(`${phone}:video`, {})
      room.emit('join')
      await vi.advanceTimersByTimeAsync(1_000)
      expect(hardware.on()).toEqual(['audio', 'video'])
      return { publisher, opens: () => hardware.opened.filter(({ kind }) => kind === 'audio').length }
    }
    const mute = () => { for (const track of hardware.opened.filter(({ kind }) => kind === 'audio').at(-1)!.tracks) (track as { muted: boolean }).muted = true }
    afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

    it.each(['zeros', 'muted'])('is opened afresh by Try, and the camera goes on (%s)', async how => {
      const { publisher, opens } = await start('prompt')
      if (how === 'zeros') silent.now = true
      else mute()
      await vi.advanceTimersByTimeAsync(3 * 60_000)
      expect(publisher.failed.value).toBe(true)
      expect(publisher.cameraOnly.value).toBe(false)
      // The browser could ask, so not by itself.
      expect(opens()).toBe(1)
      silent.now = false
      const allowed = publisher.allowCapture()
      // Until it has been seen sending.
      await vi.advanceTimersByTimeAsync(7_000)
      await allowed
      expect(opens()).toBeGreaterThan(1)
      expect(publisher.failed.value).toBe(false)
      expect(publisher.publishing.value).toBe(true)
      expect(hardware.on()).toEqual(['audio', 'video'])
      expect(hardware.opened.filter(({ kind }) => kind === 'video')).toHaveLength(1)
    })

    it.each([
      ['by itself', undefined], ['by Try', undefined], ['by itself', true], ['by Try', true]
    ] as const)('keeps the picture while another app has the microphone (%s, home Wi-Fi: %s)', async (how, direct) => {
      const { publisher } = await start(how === 'by Try' ? 'prompt' : 'granted', direct)
      const camera = hardware.opened.find(({ kind }) => kind === 'video')!
      const old = hardware.opened.find(({ kind }) => kind === 'audio')!
      const tracks = () => [...old.tracks] as (EventTarget & { muted: boolean })[]
      const microphone = liveKit.module.createLocalAudioTrack
      const works = microphone.getMockImplementation()!
      const busy = vi.fn(async () => { throw Object.assign(new Error('in use'), { name: 'NotReadableError' }) })
      microphone.mockImplementation(busy as never)
      try {
        for (const track of tracks()) { track.muted = true; track.dispatchEvent(new Event('mute')) }
        await vi.advanceTimersByTimeAsync(60_000)
        if (how === 'by Try') {
          await publisher.allowCapture()
          await vi.advanceTimersByTimeAsync(1_000)
        }
        expect(busy).toHaveBeenCalled()
        expect(publisher.failed.value).toBe(true)
        expect(camera.tracks.size).toBeGreaterThan(0)
        expect(old.tracks.size).toBeGreaterThan(0)
        expect(liveKit.FakeRoom.last.published.size).toBe(2)
        // The call ends, and the system gives it back.
        microphone.mockImplementation(works)
        for (const track of tracks()) { track.muted = false; track.dispatchEvent(new Event('unmute')) }
        await vi.advanceTimersByTimeAsync(10_000)
        expect(publisher.failed.value).toBe(false)
        expect(hardware.on()).toEqual(['audio', 'video'])
        expect(hardware.opened.filter(({ kind }) => kind === 'video')).toHaveLength(1)
      } finally {
        microphone.mockImplementation(works)
      }
    })

    it.each([['zeros', undefined], ['zeros', true], ['muted', undefined], ['muted', true]] as const)('opens it after Try, however late somebody taps Allow, with the picture on meanwhile (%s, home Wi-Fi: %s)', async (how, direct) => {
      const { publisher } = await start('prompt', direct)
      const microphone = liveKit.module.createLocalAudioTrack
      const works = microphone.getMockImplementation()!
      let allow = (): void => undefined
      microphone.mockImplementation(async options => {
        await new Promise<void>(resolve => { allow = resolve })
        microphone.mockImplementation(works)
        return works(options)
      })
      try {
        if (how === 'zeros') silent.now = true
        else for (const track of hardware.opened.find(({ kind }) => kind === 'audio')!.tracks) { (track as { muted: boolean }).muted = true; (track as EventTarget).dispatchEvent(new Event('mute')) }
        await vi.advanceTimersByTimeAsync(61_000)
        expect(publisher.failed.value).toBe(true)
        const old = hardware.opened.find(({ kind }) => kind === 'audio')!
        void publisher.allowCapture()
        await vi.advanceTimersByTimeAsync(25_000)
        expect(hardware.on()).toEqual(['audio', 'video'])
        expect(old.tracks.size).toBeGreaterThan(0)
        expect(publisher.asking.value).toBe(true)
        // The parents hear what it waits for.
        expect(directPhone.tell).toHaveBeenLastCalledWith('ask')
        // Also once another phone has joined, which starts nothing that works.
        const room = liveKit.FakeRoom.last
        room.remoteParticipants.set('11111111-2222-4333-8444-555555555555:video', {})
        room.emit('join')
        await vi.advanceTimersByTimeAsync(10_000)
        expect(publisher.viewerCount.value).toBe(2)
        expect(publisher.asking.value).toBe(true)
        expect(directPhone.tell).toHaveBeenLastCalledWith('ask')
        silent.now = false
        // The old one stays dead: what works now is a new one.
        allow()
        await vi.advanceTimersByTimeAsync(10_000)
        expect(old.tracks.size).toBe(0)
        expect(publisher.asking.value).toBe(false)
        expect(publisher.failed.value).toBe(false)
        expect(hardware.on()).toEqual(['audio', 'video'])
        expect(hardware.opened.filter(({ kind }) => kind === 'video')).toHaveLength(1)
      } finally {
        microphone.mockImplementation(works)
      }
    })

    it('opens the microphone again while the camera is still busy', async () => {
      const { publisher, opens } = await start('granted')
      const camera = hardware.opened.find(({ kind }) => kind === 'video')!
      const works = liveKit.module.createLocalVideoTrack.getMockImplementation()!
      liveKit.module.createLocalVideoTrack.mockImplementation(async () => { throw Object.assign(new Error('in use'), { name: 'NotReadableError' }) })
      try {
        for (const { tracks } of hardware.opened) for (const track of tracks) (track as { muted: boolean }).muted = true
        await vi.advanceTimersByTimeAsync(30_000)
        expect(opens()).toBeGreaterThan(1)
        expect(hardware.on()).toEqual(['audio', 'video'])
        expect(camera.tracks.size).toBeGreaterThan(0)
        expect(publisher.cameraOnly.value).toBe(true)
      } finally {
        liveKit.module.createLocalVideoTrack.mockImplementation(works)
      }
    })

    it('keeps saying so after the parent leaves, until Try finds it working', async () => {
      const { publisher } = await start('prompt')
      silent.now = true
      await vi.advanceTimersByTimeAsync(60_000)
      leave(liveKit.FakeRoom.last)
      await vi.advanceTimersByTimeAsync(10 * 60_000)
      expect(hardware.on()).toEqual([])
      expect(publisher.failed.value).toBe(true)
      await publisher.allowCapture()
      expect(publisher.failed.value).toBe(true)
      silent.now = false
      await publisher.allowCapture()
      expect(publisher.failed.value).toBe(false)
      expect(hardware.on()).toEqual([])
    })

    it('opens it again by itself where no question can come up, less and less often', async () => {
      const { publisher, opens } = await start('granted')
      silent.now = true
      await vi.advanceTimersByTimeAsync(40_000)
      // Once to see whether it opens, once to send.
      expect(opens()).toBe(3)
      await vi.advanceTimersByTimeAsync(60 * 60_000)
      expect(opens()).toBeGreaterThan(8)
      expect(opens()).toBeLessThan(30)
      silent.now = false
      await vi.advanceTimersByTimeAsync(60_000)
      expect(publisher.failed.value).toBe(false)
      const before = opens()
      await vi.advanceTimersByTimeAsync(30 * 60_000)
      expect(opens()).toBe(before)
      expect(hardware.on()).toEqual(['audio', 'video'])
    })
  })

  describe('when only the camera is gone', () => {
    const broken = (name = 'NotReadableError') => liveKit.module.createLocalVideoTrack.mockRejectedValue(Object.assign(new Error('no camera'), { name }))
    afterEach(() => { liveKit.module.createLocalVideoTrack.mockReset().mockImplementation(async (options: unknown) => new liveKit.module.LocalVideoTrack(hardware.open('video', options))) })

    it.each([['NotReadableError', 'camera'], ['NotAllowedError', 'camera-blocked']])('tells every phone the right reason for %s, and the sound goes on', async (name, reason) => {
      const { publisher, room } = await idle()
      broken(name)
      room.remoteParticipants.set(`${phone}:video`, {})
      room.emit('join')
      await vi.waitFor(() => expect(directPhone.tell).toHaveBeenLastCalledWith(reason), { timeout: 8_000 })
      expect(hardware.on()).toEqual(['audio'])
      expect(publisher.state.value).toBe('connected')
      expect(publisher.failed.value).toBe(reason === 'camera')
      expect(publisher.cameraOnly.value).toBe(reason === 'camera')
      expect(publisher.cameraRefused.value).toBe(reason === 'camera-blocked')
      expect(publisher.publishing.value).toBe(false)
    }, 15_000)

    it('says both are blocked once the microphone is refused too', async () => {
      const { publisher } = await idle()
      broken('NotAllowedError')
      await expect(directPhone.open('video', vi.fn())).rejects.toThrow('no camera')
      expect(publisher.cameraRefused.value).toBe(true)
      liveKit.module.createLocalAudioTrack.mockRejectedValueOnce(Object.assign(new Error('no microphone'), { name: 'NotAllowedError' }))
      await expect(directPhone.open('audio', vi.fn())).rejects.toThrow('no microphone')
      expect(publisher.capture.value).toBe('blocked')
      expect(publisher.cameraRefused.value).toBe(false)
    })

    it('says so to phones on the home Wi-Fi alone, and stops once both work', async () => {
      const { publisher } = await idle()
      broken()
      await directPhone.open('audio', vi.fn())
      await expect(directPhone.open('video', vi.fn())).rejects.toThrow('no camera')
      directPhone.phones.value = ['one']
      await vi.waitFor(() => expect(directPhone.tell).toHaveBeenLastCalledWith('camera'), { timeout: 8_000 })
      expect(publisher.viewerCount.value).toBe(1)
      liveKit.module.createLocalVideoTrack.mockImplementation(async (options: unknown) => new liveKit.module.LocalVideoTrack(hardware.open('video', options)))
      await directPhone.open('video', vi.fn())
      directPhone.complete.value = true
      await vi.waitFor(() => expect(directPhone.tell).toHaveBeenLastCalledWith('ready'))
      expect(publisher.failed.value).toBe(false)
      expect(publisher.publishing.value).toBe(true)
    }, 15_000)

    it.each(['audio', 'video'] as const)('asks afresh for a hung %s request when somebody taps Allow, for the phone waiting too', async kind => {
      const { publisher } = await idle()
      const create = kind === 'video' ? liveKit.module.createLocalVideoTrack : liveKit.module.createLocalAudioTrack
      create.mockImplementationOnce(() => new Promise<never>(() => undefined))
      const waiting = directPhone.open(kind, vi.fn())
      waiting.catch(() => undefined)
      await new Promise(resolve => setTimeout(resolve, 20))
      await publisher.allowCapture()
      expect(publisher.error.value).toBeNull()
      expect((await waiting).track.readyState).toBe('live')
      expect(hardware.opened.filter(device => device.kind === kind)).toHaveLength(1)
      expect(hardware.on()).toEqual([kind])
    })

    // A real session on the iPad, with a phone whose connection always works.
    const session = async () => {
      vi.stubGlobal('RTCPeerConnection', FakePeer)
      vi.stubGlobal('navigator', Object.create(navigator, { userAgent: { value: navigator.userAgent }, permissions: { value: { query: async () => ({ state: 'prompt' }) } } }))
      const key = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64url')
      const { grant, publicKey } = signGrant(key, { kind: 'member', nursery: 'maya', device: 'one', fingerprint: print('BB'), at: Date.now(), accessEndsAt: null })
      let hear!: (message: PhoneMessage, from: string) => void
      const nursery = createDirectNursery({
        nurseryId: 'maya', openMedia: directPhone.open, mayAskAgain: directPhone.mayAskAgain, wanted: () => true,
        signal: { send: () => true, listen: listener => { hear = listener; return () => undefined } },
        identity: async () => ({ certificate: {} as RTCCertificate, fingerprint: print('AA'), grant: 'own', publicKey, now: () => Date.now() }),
        allowed: async () => ['one'], onPhones: () => undefined
      })
      directPhone.opened.mockImplementation(kind => nursery.opened(kind))
      FakePeer.all = []
      hear({ type: 'offer', session: 'one-1', sdp: describeAs(print('BB')), grant }, 'one')
      await vi.waitFor(() => expect(hardware.on()).toEqual(['audio', 'video']))
      const peer = FakePeer.all[0]!
      peer.connect()
      return { nursery, sent: (kind: 'audio' | 'video') => peer.transceivers[kind === 'audio' ? 0 : 1]!.sender.track as MediaStreamTrack | null }
    }

    it.each(['refused', 'hanging'])('brings the picture back on a direct phone after a %s camera and Allow, without a gap in the sound', async how => {
      const { publisher } = await idle()
      const { nursery, sent } = await session()
      try {
        await vi.waitFor(() => expect(sent('video')?.readyState).toBe('live'))
        const [sound, picture] = [sent('audio')!, sent('video')!]
        const camera = liveKit.module.createLocalVideoTrack
        const works = camera.getMockImplementation()!
        vi.useFakeTimers()
        camera.mockClear()
        if (how === 'refused') broken('NotAllowedError')
        else camera.mockImplementation(() => new Promise<never>(() => undefined))
        hardware.FakeTrack.fail(hardware.opened.find(({ kind }) => kind === 'video')!)
        await vi.advanceTimersByTimeAsync(120_000)
        expect(sent('video')).toBeNull()
        // Asked once, when it ended, and not again by itself.
        expect(camera).toHaveBeenCalledTimes(1)
        camera.mockImplementation(works)
        const allowed = publisher.allowCapture()
        await vi.advanceTimersByTimeAsync(100)
        await allowed
        expect(sent('video')?.readyState).toBe('live')
        expect(sent('video')).not.toBe(picture)
        // One tap opens it once: a second request could be a second prompt.
        expect(camera).toHaveBeenCalledTimes(2)
        expect(sent('audio')).toBe(sound)
        expect(sound.readyState).toBe('live')
        expect(hardware.opened.filter(({ kind }) => kind === 'audio')).toHaveLength(1)
      } finally {
        nursery.close()
        directPhone.opened.mockReset()
        vi.useRealTimers()
        vi.unstubAllGlobals()
      }
      expect(hardware.on()).toEqual([])
    })

    it('does not call it only the camera when the microphone fails too', async () => {
      const { publisher } = await idle()
      broken()
      liveKit.module.createLocalAudioTrack.mockRejectedValueOnce(new Error('no microphone'))
      await expect(directPhone.open('audio', vi.fn())).rejects.toThrow()
      await expect(directPhone.open('video', vi.fn())).rejects.toThrow()
      expect(publisher.failed.value).toBe(true)
      expect(publisher.cameraOnly.value).toBe(false)
    })
  })
})
