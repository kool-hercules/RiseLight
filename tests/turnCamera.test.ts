// @vitest-environment happy-dom
import { enableAutoUnmount, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { computed, defineComponent, ref } from 'vue'
import type { CaptureKind, Copy } from '../utils/nurseryCapture'

// The front or the back camera, changed from a phone: the real publisher and
// the real owner of the camera, with made-up cameras of which only one can be on.

const world = vi.hoisted(() => {
  type Way = 'works' | 'busy' | 'black' | 'hangs'
  class Source extends EventTarget {
    readyState = 'live'
    constructor(readonly kind: string, readonly facing: string | undefined, public muted: boolean, readonly device: { copies: Set<Source> }) { super(); device.copies.add(this) }
    getSettings() { return { facingMode: this.facing } }
    clone() { return new Source(this.kind, this.facing, this.muted, this.device) }
    stop() { this.readyState = 'ended'; this.device.copies.delete(this) }
  }
  const state = {
    ways: { user: 'works', environment: 'works' } as Record<string, Way>,
    /** On their own at that time: cameras, and microphones. */
    on: [] as { kind: string; facing?: string; copies: Set<Source> }[],
    most: 0, asked: [] as string[], says: true, microphones: 0
  }
  const running = (kind: string) => state.on.filter(device => device.kind === kind && device.copies.size)
  const track = (kind: string, facing?: string, muted = false) => {
    const device = { kind, facing, copies: new Set<Source>() }
    state.on.push(device)
    const source = new Source(kind, facing, muted, device)
    if (kind === 'video') state.most = Math.max(state.most, running('video').length)
    return { kind, mediaStreamTrack: source, stop: () => source.stop(), on: vi.fn(), attach: vi.fn(), detach: vi.fn() }
  }
  class FakeRoom {
    static last: FakeRoom
    state = 'disconnected'
    handlers = new Map<string, (...args: unknown[]) => void>()
    remoteParticipants = new Map<string, object>()
    trackPublications = new Map<object, { track: object }>()
    localParticipant = {
      trackPublications: this.trackPublications,
      publishTrack: async (one: object) => { this.trackPublications.set(one, { track: one }) },
      unpublishTrack: async (one: object) => { this.trackPublications.delete(one) },
      publishData: async () => undefined, setAttributes: async () => undefined
    }
    connect = async () => { this.state = 'connected' }
    disconnect = vi.fn()
    constructor() { FakeRoom.last = this }
    on(event: string, handler: (...args: unknown[]) => void) { this.handlers.set(event, handler); return this }
  }
  /** What LiveKit makes of a copy it is given. */
  class Shared { on = vi.fn(); constructor(readonly mediaStreamTrack: Source) {} stop() { this.mediaStreamTrack.stop() } }
  return {
    state, running, FakeRoom,
    module: {
      Room: FakeRoom, LocalAudioTrack: Shared, LocalVideoTrack: Shared, RoomEvent: { ParticipantConnected: 'join' },
      DisconnectReason: {}, Track: { Source: {} }, TrackEvent: { Ended: 'ended', Restarted: 'restarted' }, VideoPresets: { h720: { resolution: {} } },
      createLocalAudioTrack: async () => { state.microphones++; return track('audio') },
      createLocalVideoTrack: async ({ facingMode, deviceId }: { facingMode?: string; deviceId?: object }) => {
        const facing = deviceId ? 'user' : facingMode!
        state.asked.push(deviceId ? 'chosen' : facing)
        const way = state.ways[facing]
        if (way === 'hangs') return new Promise(() => undefined)
        if (way === 'busy') throw Object.assign(new Error('Could not start video source'), { name: 'NotReadableError' })
        return track('video', state.says ? facing : undefined, way === 'black')
      }
    }
  }
})
vi.mock('livekit-client', () => world.module)
vi.mock('../utils/nativeMonitorAudio', () => ({ setNativeAudioMode: async () => undefined, usesNativeMonitorAudio: () => false }))
vi.mock('../utils/silentSound', () => ({ isSilent: async () => false }))
vi.mock('../composables/useMonitorCredential', () => ({
  useMonitorCredential: () => ({ credential: ref({ deviceId: 'nursery', secret: 's', role: 'monitor', monitorId: 'm', householdId: 'h', displayName: 'N' }), load: async () => undefined })
}))
const chosen = ref<string | null>(null)
const cameras = ref<object[]>([])
vi.mock('../composables/useMonitorDevices', () => ({
  useMonitorDevices: () => ({ cameras, cameraId: computed(() => chosen.value), microphoneId: ref(null), refresh: async () => undefined, selectCamera: (id: string | null) => { chosen.value = id } })
}))
const shared = { on: false }
vi.mock('../utils/monitorApi', async original => ({
  ...await original<typeof import('../utils/monitorApi')>(),
  getMediaToken: async () => ({ token: 'jwt', wsUrl: 'wss://test', roomName: 'room', role: 'monitor', purpose: 'video', direct: shared.on })
}))
// A phone that is streamed to directly, which borrows as utils/direct/nursery.ts does.
let borrow: (kind: CaptureKind, gone: () => void) => Promise<Copy>
vi.mock('../composables/useDirectStreams', () => ({ useDirectStreams: (options: { openMedia: typeof borrow }) => {
  borrow = options.openMedia
  return new Proxy({ phones: ref([]), complete: ref(false), sound: ref(false), lineOpen: () => false, say: () => false }, { get: (own, name) => name in own ? own[name as keyof typeof own] : () => undefined })
} }))

import { useMonitorPublisher } from '../composables/useMonitorPublisher'

enableAutoUnmount(afterEach)
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms)
/** What LiveKit sends now. */
const sent = () => [...world.FakeRoom.last.trackPublications.keys()].map(one => (one as { mediaStreamTrack: { kind: string; facing?: string; readyState: string } }).mediaStreamTrack)
const picture = () => sent().filter(({ kind, readyState }) => kind === 'video' && readyState === 'live').map(({ facing }) => facing)
const watched = async (permission = 'granted') => {
  // Where a permission that was given lasts. Safari’s own rules are in capturePermission.test.ts.
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Chrome')
  vi.spyOn(navigator.permissions, 'query').mockResolvedValue({ state: permission } as PermissionStatus)
  let publisher!: ReturnType<typeof useMonitorPublisher>
  const settings = ref({ monitorEnabled: true })
  mount(defineComponent({ setup: () => { publisher = useMonitorPublisher(settings as never); return () => null } }))
  await pass(100)
  world.FakeRoom.last.remoteParticipants.set('7837fa47-f652-44dd-8347-9b94a192692a:video', {})
  world.FakeRoom.last.handlers.get('join')!()
  await pass(100)
  return { publisher, settings }
}
const turn = async (publisher: ReturnType<typeof useMonitorPublisher>, to: 'user' | 'environment', ms = 20_000) => {
  const turning = publisher.turnCamera(to)
  await pass(ms)
  return turning
}

beforeEach(() => {
  vi.useFakeTimers()
  Object.assign(world.state, { ways: { user: 'works', environment: 'works' }, on: [], most: 0, asked: [], says: true, microphones: 0 })
  chosen.value = null
  cameras.value = [{}, {}]
})
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

describe.each([['LiveKit’s own', false], ['one shared with direct phones', true]])('another camera, by a phone: %s', (_name, isShared) => {
  beforeEach(() => { shared.on = isShared })

  it('changes to it and back, and never touches the microphone', async () => {
    const { publisher } = await watched()
    expect(publisher.camera.value).toEqual({ facing: 'user', can: true })
    expect(await turn(publisher, 'environment')).toBeNull()
    expect(picture()).toEqual(['environment'])
    expect(publisher.camera.value.facing).toBe('environment')
    expect(await turn(publisher, 'user')).toBeNull()
    expect(picture()).toEqual(['user'])
    expect([world.state.most, world.state.microphones, world.running('video').length]).toEqual([1, 1, 1])
  })

  it.each(['busy', 'black', 'hangs'] as const)('brings the old one back when the new one is %s', async way => {
    const { publisher } = await watched()
    world.state.ways.environment = way
    expect(await turn(publisher, 'environment')).toBe('failed')
    expect(picture()).toEqual(['user'])
    expect(publisher.camera.value).toEqual({ facing: 'user', can: true })
    expect(publisher.cameraFacing.value).toBe('user')
    expect(world.state.microphones).toBe(1)
    expect(publisher.failed.value).toBe(false)
  })

  it('goes back to the camera that was chosen on the iPad, which stays saved', async () => {
    chosen.value = 'desk'
    const { publisher } = await watched()
    world.state.ways.environment = 'busy'
    expect(await turn(publisher, 'environment')).toBe('failed')
    expect(world.state.asked.at(-1)).toBe('chosen')
    world.state.ways.environment = 'works'
    expect(await turn(publisher, 'environment')).toBeNull()
    expect(chosen.value).toBe('desk')
    await publisher.flipCamera()
    await pass(100)
    expect(picture()).toEqual(['user'])
  })

  it('tries the old one again when that doesn’t open at once either', async () => {
    const { publisher } = await watched()
    world.state.ways = { user: 'busy', environment: 'busy' }
    const turning = publisher.turnCamera('environment')
    await pass(500)
    expect(picture()).toEqual([])
    world.state.ways.user = 'works'
    await pass(20_000)
    expect(await turning).toBe('failed')
    expect(picture()).toEqual(['user'])
  })

  it('changes nothing where the browser could ask, or where there is no other', async () => {
    const { publisher } = await watched('prompt')
    expect(await turn(publisher, 'environment')).toBe('tap')
    expect(world.state.asked).toEqual(['user'])
    cameras.value = [{}]
    expect(publisher.camera.value.can).toBe(false)
  })

  it('leaves everything off when monitoring is switched off meanwhile', async () => {
    const { publisher, settings } = await watched()
    world.state.ways.environment = 'hangs'
    const turning = publisher.turnCamera('environment')
    await pass(1_000)
    settings.value = { monitorEnabled: false }
    await pass(30_000)
    await turning
    expect(world.running('video')).toEqual([])
    expect(world.running('audio')).toEqual([])
  })
})

it('gives a phone at home the new camera too, and the old one back', async () => {
  shared.on = true
  const { publisher } = await watched()
  let has: Copy | null = null
  const take = async (): Promise<void> => {
    for (;;) try { has = await borrow('video', () => { has = null; void take() }); return } catch { await new Promise(resolve => setTimeout(resolve, 1_000)) }
  }
  await take()
  const facing = () => (has?.track as unknown as { facing: string } | undefined)?.facing
  expect(await turn(publisher, 'environment')).toBeNull()
  expect([facing(), has!.track.readyState]).toEqual(['environment', 'live'])
  world.state.ways.user = 'busy'
  expect(await turn(publisher, 'user')).toBe('failed')
  expect([facing(), has!.track.readyState]).toEqual(['environment', 'live'])
  expect(world.state.most).toBe(1)
})

it('offers nothing where the camera doesn’t say which way it faces', async () => {
  shared.on = false
  world.state.says = false
  const { publisher } = await watched()
  expect(publisher.camera.value).toEqual({ facing: null, can: false })
  expect(await turn(publisher, 'environment')).toBe('not-now')
})
