// @vitest-environment happy-dom
import { enableAutoUnmount, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { computed, defineComponent, ref } from 'vue'
import type { CaptureKind, Copy } from '../utils/nurseryCapture'

// The front or the back camera, changed from a phone: the real publisher and
// the real owner of the camera, with made-up cameras of which only one can be on.

const world = vi.hoisted(() => {
  type Way = 'works' | 'busy' | 'black' | 'hangs' | 'waits'
  class Source extends EventTarget {
    readyState = 'live'
    constructor(readonly kind: string, readonly facing: string | undefined, public muted: boolean, readonly device: { copies: Set<Source> }) { super(); device.copies.add(this) }
    getSettings() { return { facingMode: this.facing } }
    clone() { return new Source(this.kind, this.facing, this.muted, this.device) }
    /** Another size or rate, for a sharper picture at home (sharperPicture.ts). */
    applyConstraints(wanted: object) { state.reshaped.push([this.facing, wanted]); return state.answers ? Promise.resolve() : new Promise(() => undefined) }
    stop() { this.readyState = 'ended'; this.device.copies.delete(this) }
  }
  const state = {
    ways: { user: 'works', environment: 'works' } as Record<string, Way>,
    /** On their own at that time: cameras, and microphones. */
    on: [] as { kind: string; facing?: string; copies: Set<Source> }[],
    /** Let the cameras that were asked for go on, the first one first. */
    waiting: [] as (() => void)[],
    most: 0, asked: [] as string[], says: true, microphones: 0,
    reshaped: [] as [string | undefined, object][], answers: true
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
        if (way === 'waits') await new Promise<void>(go => state.waiting.push(go))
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
/** The real ones, where a test wants them. */
let devices: ReturnType<typeof import('../composables/useMonitorDevices').useMonitorDevices> | null = null
const cameras = ref<object[]>([])
vi.mock('../composables/useMonitorDevices', () => ({
  useMonitorDevices: () => devices ?? ({ cameras, cameraId: computed(() => chosen.value), chosenCamera: chosen, countCameras: async () => cameras.value.length, microphoneId: ref(null), refresh: async () => undefined, selectCamera: (id: string | null) => { chosen.value = id } })
}))
const shared: { on: boolean; notices?: string } = { on: false }
// Listening and looking itself is tested in roomNotice*.test.ts.
const notice = vi.hoisted(() => ({ used: { audio: null, video: null } as Record<string, { facing?: string; readyState: string } | null>, forgot: 0, seen: [] as (string | null)[] }))
vi.mock('../utils/roomNotice/roomNotice', () => ({
  createRoomNotice: () => ({
    use: (kind: string, track: { facing?: string; readyState: string } | null) => { notice.used[kind] = track; if (kind === 'video') notice.seen.push(track?.facing ?? null) },
    relearn: vi.fn(), backOnline: vi.fn(), lookAfresh: () => { notice.forgot++; notice.seen.push('forgotten') }, stop: vi.fn()
  })
}))
vi.mock('../utils/monitorApi', async original => ({
  ...await original<typeof import('../utils/monitorApi')>(),
  getMediaToken: async () => ({ token: 'jwt', wsUrl: 'wss://test', roomName: 'room', role: 'monitor', purpose: 'video', direct: shared.on, ...(shared.notices && { nursery: { id: 'm', displayName: 'N' }, notices: shared.notices }) })
}))
// A phone that is streamed to directly, which borrows as utils/direct/nursery.ts does.
let borrow: (kind: CaptureKind, gone: () => void) => Promise<Copy>
const complete = ref(false)
vi.mock('../composables/useDirectStreams', () => ({ useDirectStreams: (options: { openMedia: typeof borrow }) => {
  borrow = options.openMedia
  return new Proxy({ phones: ref([]), complete, sound: ref(false), lineOpen: () => false, say: () => false }, { get: (own, name) => name in own ? own[name as keyof typeof own] : () => undefined })
} }))

import { useMonitorPublisher } from '../composables/useMonitorPublisher'

enableAutoUnmount(afterEach)
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms)
/** What LiveKit sends now. */
const sent = () => [...world.FakeRoom.last.trackPublications.keys()].map(one => (one as { mediaStreamTrack: { kind: string; facing?: string; readyState: string } }).mediaStreamTrack)
const picture = () => sent().filter(({ kind, readyState }) => kind === 'video' && readyState === 'live').map(({ facing }) => facing)
/** One more phone, through LiveKit. */
const join = async () => {
  world.FakeRoom.last.remoteParticipants.set('7837fa47-f652-44dd-8347-9b94a192692a:video', {})
  world.FakeRoom.last.handlers.get('join')!()
  await pass(100)
}
/** One at home, which asks for the camera again whenever it is changed. */
const atHome = async () => {
  const phone = { has: null as Copy | null, facing: () => (phone.has?.track as unknown as { facing: string } | undefined)?.facing }
  const take = async (): Promise<void> => {
    for (;;) try { phone.has = await borrow('video', () => { phone.has = null; void take() }); return } catch { await new Promise(resolve => setTimeout(resolve, 1_000)) }
  }
  await take()
  return phone
}
const watched = async (permission = 'granted', throughLiveKit = true) => {
  // Where a permission that was given lasts. Safari’s own rules are in capturePermission.test.ts.
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Chrome')
  vi.spyOn(navigator.permissions, 'query').mockResolvedValue({ state: permission } as PermissionStatus)
  let publisher!: ReturnType<typeof useMonitorPublisher>
  const settings = ref({ monitorEnabled: true })
  mount(defineComponent({ setup: () => { publisher = useMonitorPublisher(settings as never); return () => null } }))
  await pass(100)
  if (throughLiveKit) await join()
  return { publisher, settings }
}
const turn = async (publisher: ReturnType<typeof useMonitorPublisher>, to: 'user' | 'environment', ms = 20_000) => {
  const turning = publisher.turnCamera(to)
  await pass(ms)
  return turning
}

beforeEach(() => {
  vi.useFakeTimers()
  delete shared.notices
  localStorage.clear()
  notice.forgot = 0
  notice.seen = []
  Object.assign(world.state, { ways: { user: 'works', environment: 'works' }, on: [], waiting: [], most: 0, asked: [], says: true, microphones: 0, reshaped: [], answers: true })
  chosen.value = null
  devices = null
  complete.value = false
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

  it('never lets the microphone wait, even for cameras that hang, and answers well before a phone gives up', async () => {
    const { publisher } = await watched()
    world.state.ways = { user: 'hangs', environment: 'hangs' }
    const answered = vi.fn()
    void publisher.turnCamera('environment').then(answered)
    const heard = () => sent().filter(({ kind, readyState }) => kind === 'audio' && readyState === 'live').length
    for (const at of [1_000, 12_000, 24_000]) {
      await pass(at - (at === 1_000 ? 0 : at - 11_000))
      // The system takes the microphone away for a moment.
      const [microphone] = [...world.FakeRoom.last.trackPublications.keys()].filter(one => (one as { mediaStreamTrack: { kind: string } }).mediaStreamTrack.kind === 'audio') as { stop: () => void; on: ReturnType<typeof vi.fn> }[]
      microphone!.stop()
      expect(heard()).toBe(0)
      microphone!.on.mock.calls.find(([event]) => event === 'ended')![1]()
      await pass(50)
      expect(heard()).toBe(1)
      expect(answered).not.toHaveBeenCalled()
    }
    await pass(7_000)
    expect(answered).toHaveBeenCalledWith('failed')
    world.state.ways = { user: 'works', environment: 'works' }
    await pass(60_000)
    expect(picture()).toEqual(['user'])
    expect(world.running('video')).toHaveLength(1)
  })

  it('lets go of a camera that answers only once the turn is over, and keeps the one that comes back after it', async () => {
    const { publisher } = await watched()
    world.state.ways = { user: 'hangs', environment: 'hangs' }
    const turning = publisher.turnCamera('environment')
    await pass(20_000)
    // The last one the turn asks for, just before its 30 seconds are over.
    world.state.ways.user = 'waits'
    await pass(9_900)
    expect(world.state.waiting).toHaveLength(1)
    await pass(200)
    expect(await turning).toBe('failed')
    world.state.waiting.shift()!()
    await pass(50)
    // Shared, whoever asks next gets the same camera: it, LiveKit's copy and none of the turn's.
    expect(world.running('video').map(({ copies }) => copies.size)).toEqual(isShared ? [2] : [])
    world.state.ways.user = 'works'
    for (const go of world.state.waiting.splice(0)) go()
    await pass(30_000)
    expect(picture()).toEqual(['user'])
    expect(world.running('video').map(({ copies }) => copies.size)).toEqual([isShared ? 2 : 1])
    expect(world.state.most).toBe(1)
  })

  it.each(['in its list', 'with its button'])('leaves a camera alone that somebody chose at the iPad meanwhile, %s', async how => {
    const { publisher } = await watched()
    expect(await turn(publisher, 'environment')).toBeNull()
    world.state.ways.user = 'hangs'
    const turning = publisher.turnCamera('user')
    await pass(1_000)
    world.state.ways.user = 'works'
    if (how === 'in its list') chosen.value = 'desk'
    else void publisher.flipCamera()
    await pass(20_000)
    expect(await turning).toBe('changed')
    expect(world.state.asked.at(-1)).toBe(how === 'in its list' ? 'chosen' : 'environment')
    expect(picture()).toEqual([how === 'in its list' ? 'user' : 'environment'])
    expect(publisher.cameraFacing.value).toBe(how === 'in its list' ? 'user' : 'environment')
    expect(world.running('video')).toHaveLength(1)
  })

  it('doesn’t turn the camera that somebody looks at on the iPad', async () => {
    const { publisher } = await watched()
    void publisher.previewCamera(document.createElement('video'))
    await pass(100)
    const asked = world.state.asked.length
    expect(await turn(publisher, 'environment')).toBe('not-now')
    expect(world.state.asked).toHaveLength(asked)
    await publisher.stopCameraPreview()
    expect(await turn(publisher, 'environment')).toBeNull()
  })

  it('makes way for somebody who wants to look at it on the iPad', async () => {
    const { publisher } = await watched()
    world.state.ways.environment = 'hangs'
    const turning = publisher.turnCamera('environment')
    await pass(1_000)
    const looking = publisher.previewCamera(document.createElement('video'))
    await pass(15_000)
    await looking
    expect(await turning).toBe('failed')
    expect(picture()).toEqual(['user'])
    expect(publisher.cameraFacing.value).toBe('user')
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
  // The camera itself, LiveKit's copy and the phone's: whoever turned it kept none.
  expect(world.running('video').map(({ copies }) => copies.size)).toEqual([3])
  world.FakeRoom.last.remoteParticipants.clear()
  world.FakeRoom.last.handlers.get('join')!()
  await pass(100)
  expect(await turn(publisher, 'user')).toBe('failed')
  world.state.ways.user = 'works'
  expect(await turn(publisher, 'user')).toBeNull()
  expect(world.running('video').map(({ copies }) => copies.size)).toEqual([2])
  has!.giveBack()
  expect(world.running('video')).toEqual([])
})

it.each([true, false])('turns a camera that a phone at home had made sharper or slower, whether it answered that (%s) or not', async answers => {
  shared.on = true
  const { publisher } = await watched()
  let has: Copy | null = null
  const take = async (): Promise<void> => { has = await borrow('video', () => { has = null; void take() }) }
  await take()
  world.state.answers = answers
  void has!.shape!({ width: 1280, height: 720, frameRate: 5 }).catch(() => undefined)
  await pass(0)
  const old = has!
  expect(await turn(publisher, 'environment')).toBeNull()
  expect(picture()).toEqual(['environment'])
  expect((has!.track as unknown as { facing: string }).facing).toBe('environment')
  // The new one is as it was opened, and nothing meant for the old one reaches it.
  await old.shape!({ width: 1920, height: 1080, frameRate: 15 })
  old.giveBack()
  await pass(30_000)
  expect(world.state.reshaped.map(([facing]) => facing)).toEqual(['user'])
  expect(picture()).toEqual(['environment'])
  expect(world.state.most).toBe(1)
})

it.each((['busy', 'black', 'hangs'] as const).flatMap(way => [0, 500, 1_500, 3_500].map(after => [way, after] as const)))('sends the picture to a phone that joins LiveKit after the old camera came back (new one %s, %s ms later)', async (way, after) => {
  shared.on = true
  const { publisher } = await watched('granted', false)
  const home = await atHome()
  world.state.ways.environment = way
  const turning = publisher.turnCamera('environment')
  for (let waited = 0; waited < 20_000 && world.state.asked.length < 3; waited += 10) await pass(10)
  expect(world.state.asked).toEqual(['user', 'environment', 'user'])
  await pass(after)
  await join()
  // At once, where it was back already.
  if (after) expect(picture()).toEqual(['user'])
  await pass(20_000)
  expect(await turning).toBe('failed')
  expect(picture()).toEqual(['user'])
  expect(home.facing()).toBe('user')
  expect(world.running('video').map(({ copies }) => copies.size)).toEqual([3])
})

describe.each([
  ['a back camera saved', '{"camera":"back"}', ['Front Camera', 'Back Camera']],
  ['a virtual camera first', '{}', ['OBS Virtual Camera', 'Front Camera', 'Back Camera']],
  ['nothing saved', '{}', ['Front Camera', 'Back Camera']]
])('while phones watch only at home, with %s', (_name, saved, labels) => {
  const read = vi.fn(async () => labels.map(label => ({ kind: 'videoinput', deviceId: label.split(' ')[0]!.toLowerCase(), label })))
  const begin = async (askedBefore = false) => {
    shared.on = true
    localStorage.setItem('riselight-monitor-devices-v1', saved)
    read.mockClear()
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { enumerateDevices: read, addEventListener: vi.fn() } })
    vi.resetModules()
    devices = (await vi.importActual<typeof import('../composables/useMonitorDevices')>('../composables/useMonitorDevices')).useMonitorDevices()
    const { publisher } = await watched('granted', false)
    if (askedBefore) {
      read.mockResolvedValueOnce([])
      await publisher.lookForCameras()
    }
    const home = await atHome()
    complete.value = true
    await pass(60_000)
    return { publisher, home }
  }
  // Back to what the browser itself has.
  afterEach(() => { Reflect.deleteProperty(navigator, 'mediaDevices') })

  it('doesn’t even look for other cameras until a phone that may change it asks', async () => {
    const { publisher, home } = await begin()
    expect(read).not.toHaveBeenCalled()
    expect(publisher.camera.value.can).toBe(false)
    const had = home.has
    await publisher.lookForCameras()
    await pass(60_000)
    expect(publisher.camera.value).toEqual({ facing: 'user', can: true })
    // The same one goes on, never opened afresh.
    expect(home.has).toBe(had)
    expect(had!.track.readyState).toBe('live')
    expect(world.state.asked).toEqual(['user'])
  })

  it('finds the other one once the camera is on, if a phone asked before', async () => {
    const { publisher } = await begin(true)
    expect(publisher.camera.value).toEqual({ facing: 'user', can: true })
    expect(world.state.asked).toEqual(['user'])
  })

  it('stays with the one a phone turned to, also once the list is read for LiveKit', async () => {
    const { publisher, home } = await begin()
    await publisher.lookForCameras()
    expect(await turn(publisher, 'environment')).toBeNull()
    const asked = world.state.asked.length
    await join()
    await pass(60_000)
    expect(devices!.cameras.value).toHaveLength(labels.length)
    expect(world.state.asked).toHaveLength(asked)
    expect([picture(), home.facing()]).toEqual([['environment'], 'environment'])
    // Somebody who chooses one here still goes first.
    devices!.selectCamera(devices!.cameraId.value === 'front' ? 'back' : 'front')
    await pass(20_000)
    expect(world.state.asked.at(-1)).toBe('chosen')
  })
})

it('offers nothing where the camera doesn’t say which way it faces', async () => {
  shared.on = false
  world.state.says = false
  const { publisher } = await watched()
  expect(publisher.camera.value).toEqual({ facing: null, can: false })
  expect(await turn(publisher, 'environment')).toBe('not-now')
})

describe('while phones want to be told of sound and movement', () => {
  beforeEach(() => { Object.assign(shared, { on: false, notices: 'sound and movement' }) })
  const leave = async () => {
    world.FakeRoom.last.remoteParticipants.clear()
    world.FakeRoom.last.handlers.get('join')!()
    await pass(100)
  }
  const alerts = () => (['audio', 'video'] as const).map(kind => notice.used[kind]?.readyState === 'live' ? notice.used[kind]!.facing ?? kind : null)

  it('goes on listening throughout, and looks through the new camera once nobody watches', async () => {
    const { publisher } = await watched()
    await pass(5_000)
    expect(alerts()).toEqual(['audio', 'user'])
    const heard = notice.used.audio
    expect(await turn(publisher, 'environment')).toBeNull()
    expect(picture()).toEqual(['environment'])
    expect(notice.used.audio).toBe(heard)
    await leave()
    await pass(20_000)
    expect(alerts()).toEqual(['audio', 'environment'])
    // Never one view compared with the other.
    expect(notice.seen.slice(notice.seen.lastIndexOf('user') + 1)).toContain('forgotten')
    expect([world.state.most, world.state.microphones, world.running('video').length]).toEqual([1, 1, 1])
    publisher.turnNotices(false)
    await pass(1_000)
    expect([world.running('video'), world.running('audio')]).toEqual([[], []])
    expect(publisher.failed.value).toBe(false)
  })

  it.each(['busy', 'black', 'hangs'] as const)('has the old camera again when the new one is %s, and no trouble left', async way => {
    const { publisher } = await watched()
    await pass(5_000)
    world.state.ways.environment = way
    expect(await turn(publisher, 'environment')).toBe('failed')
    expect(picture()).toEqual(['user'])
    await leave()
    await pass(60_000)
    expect(alerts()).toEqual(['audio', 'user'])
    expect(publisher.noticesHere.value.needsTap).toBeNull()
    expect(publisher.failed.value).toBe(false)
    expect([world.state.most, world.state.microphones, world.running('video').length]).toEqual([1, 1, 1])
  })

  it('tells our server of trouble while the camera doesn’t come back, and goes on listening', async () => {
    const { publisher } = await watched()
    await pass(5_000)
    world.state.ways = { user: 'busy', environment: 'busy' }
    expect(await turn(publisher, 'environment')).toBe('failed')
    await leave()
    expect(alerts()).toEqual(['audio', null])
    expect(publisher.failed.value).toBe(true)
    world.state.ways = { user: 'works', environment: 'works' }
    await pass(11 * 60_000)
    expect(alerts()).toEqual(['audio', 'user'])
    expect(publisher.failed.value).toBe(false)
  })
})
