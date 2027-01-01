// @vitest-environment happy-dom
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { defineComponent, ref } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RoomSourceEvents } from '../utils/roomSource'

// The iPhone app after a small window: WebKit goes on calling the page visible, with the
// phone locked too. Nothing may then connect, or ask our server, until somebody is back.

const native = vi.hoisted(() => ({
  say: (_: { at: string }) => {},
  hasAudio: true,
  audio: { start: vi.fn(async () => ({ state: 'connected', muted: false, nurseryPresent: true, alerting: false, accessRemoved: false })), stop: vi.fn(async () => undefined) }
}))
vi.mock('@capacitor/core', () => ({
  Capacitor: { getPlatform: () => 'ios', isNativePlatform: () => true, isPluginAvailable: (name: string) => name === 'PictureWindow' || (name === 'MonitorAudio' && native.hasAudio) },
  registerPlugin: (name: string) => name === 'PictureWindow'
    ? { addListener: async (_: string, listener: typeof native.say) => { native.say = listener } }
    : { ...native.audio, ...Object.fromEntries(['recheck', 'setMuted', 'setNurseryName', 'setBackgroundAudio', 'setBoost', 'setAudioMode'].map(call => [call, async () => undefined])), addListener: async () => ({ remove: async () => undefined }) }
}))
const credential = ref({ deviceId: 'phone', secret: 's', role: 'viewer', monitorId: 'maya', householdId: 'home', displayName: 'Phone' })
vi.mock('../composables/useMonitorCredential', () => ({ useMonitorCredential: () => ({ credential, ready: ref(true), error: ref(null), load: async () => undefined }) }))
const api = vi.hoisted(() => ({ getMediaToken: vi.fn(), getNurseries: vi.fn() }))
vi.mock('../utils/monitorApi', async original => ({ ...await original<typeof import('../utils/monitorApi')>(), ...api, monitorApiBase: () => 'https://riselight.test' }))

interface Opened { events: RoomSourceEvents; pictureSmall: () => boolean; join: ReturnType<typeof vi.fn>; leave: ReturnType<typeof vi.fn>; setPictureWanted: ReturnType<typeof vi.fn> }
const rooms = vi.hoisted(() => ({ opened: [] as unknown[] }))
const opened = rooms.opened as Opened[]
vi.mock('../utils/roomSource', () => ({
  createLiveKitSource: ({ pictureSmall }: { pictureSmall: () => boolean }, events: RoomSourceEvents) => {
    const source = { events, pictureSmall, join: vi.fn(async () => undefined), leave: vi.fn(), setPictureWanted: vi.fn(), startAudio: async () => undefined, soundBytes: async () => null, pictureBytes: async () => null }
    rooms.opened.push(source)
    return source
  }
}))

const home = vi.hoisted(() => ({ detailWanted: (): boolean => false }))
vi.mock('../utils/direct/homeRoom', async original => ({
  ...await original<typeof import('../utils/direct/homeRoom')>(),
  openHomeRoom: ({ detailWanted }: { detailWanted: () => boolean }, events: RoomSourceEvents) => {
    home.detailWanted = detailWanted
    const source = { events, join: vi.fn(async () => undefined), leave: vi.fn(), setPictureWanted: vi.fn(), startAudio: async () => undefined, soundBytes: async () => null }
    rooms.opened.push(source)
    return source
  }
}))

import { useMonitorViewer } from '../composables/useMonitorViewer'
import { useNurseries, useNurseriesRefresh } from '../composables/useNurseries'
import { isPictureSeen, onPageSeen, openPictureWindow } from '../utils/pictureWindow'

enableAutoUnmount(afterEach)
const HOUR = 60 * 60_000
const pass = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); await flushPromises() }
const say = async (at: string) => { native.say({ at }); await flushPromises() }

let inWindow: HTMLVideoElement | null = null
const exit = vi.fn(async () => {
  const before = inWindow
  inWindow = null
  before?.dispatchEvent(new Event('leavepictureinpicture'))
})
const createVideo = () => {
  const video = document.createElement('video')
  let source: unknown = null
  const shows = { every: 66, since: Date.now(), until: Infinity }
  Object.defineProperties(video, {
    srcObject: { get: () => source, set: value => { source = value } },
    paused: { get: () => false }, readyState: { get: () => 4 }, videoWidth: { get: () => 640 },
    getVideoPlaybackQuality: { value: () => ({ totalVideoFrames: 1 + Math.floor((Math.min(Date.now(), shows.until) - shows.since) / shows.every) }) },
    play: { value: async () => undefined }, requestVideoFrameCallback: { value: undefined }
  })
  video.requestPictureInPicture = async () => { inWindow = video; return {} as PictureInPictureWindow }
  return { video, shows }
}
const createTrack = (video: HTMLVideoElement) => ({
  kind: 'video', detach: vi.fn(() => { video.srcObject = null }), getReceiverStats: async () => ({ bytesReceived: 0 }),
  attach: vi.fn((to: HTMLVideoElement) => { to.srcObject = {} as MediaStream })
})

/** Watching, with the picture in the window. */
const watching = async () => {
  let viewer!: ReturnType<typeof useMonitorViewer>
  mount(defineComponent({ setup () { viewer = useMonitorViewer(); return () => null } }))
  const { video, shows } = createVideo()
  viewer.setVideoElement(video)
  await viewer.connect()
  const track = createTrack(video)
  opened.at(-1)!.events.track(track as never)
  await pass(3_000)
  expect(await openPictureWindow(video)).toBe(true)
  exit.mockClear()
  return { viewer, video, shows, track }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.clearAllMocks()
  native.hasAudio = true
  // A room that streamed directly is remembered.
  localStorage.clear()
  opened.length = 0
  inWindow = null
  exit.mockClear()
  Object.defineProperties(document, {
    pictureInPictureEnabled: { value: true, configurable: true },
    pictureInPictureElement: { get: () => inWindow, configurable: true },
    exitPictureInPicture: { value: exit, configurable: true },
    visibilityState: { value: 'visible', configurable: true }
  })
  api.getMediaToken.mockImplementation(async () => ({ token: 'jwt', wsUrl: 'wss://test', roomName: 'room', role: 'viewer', purpose: 'video' }))
  api.getNurseries.mockImplementation(async () => ({ familyName: '', homeNurseryId: 'maya', canManage: false, nurseries: [{ id: 'maya', displayName: 'Maya', online: true }] }))
  useNurseries().forget()
})
afterEach(async () => {
  await say('front')
  vi.useRealTimers()
  Reflect.deleteProperty(document, 'visibilityState')
})

describe('the window closes', () => {
  it('when its picture freezes', async () => {
    const { shows, video } = await watching()
    await say('away')
    shows.until = Date.now()
    await pass(8_000)
    expect(exit).toHaveBeenCalledOnce()
    expect(isPictureSeen(video)).toBe(false)
  })

  it('but not at 5 pictures a second, nor when most of them are lost', async () => {
    const { shows } = await watching()
    await say('away')
    for (const every of [200, 1_000, 3_000]) {
      // The count goes on from where it was.
      shows.since = Date.now() - (Date.now() - shows.since) / shows.every * every
      shows.every = every
      await pass(60_000)
      expect(exit, `one every ${every} ms`).not.toHaveBeenCalled()
    }
  })

  it('before its track is taken away', async () => {
    const { track } = await watching()
    await say('away')
    opened.at(-1)!.events.trackGone(track as never)
    expect(exit).toHaveBeenCalledOnce()
    expect(exit.mock.invocationCallOrder[0]).toBeLessThan(track.detach.mock.invocationCallOrder[0])
  })

  it('when Background sound is turned off', async () => {
    const { viewer } = await watching()
    viewer.setBackgroundSound(true)
    expect(exit).not.toHaveBeenCalled()
    viewer.setBackgroundSound(false)
    expect(exit).toHaveBeenCalledOnce()
  })
})

it('asks for the smaller copy while the picture is in the window, and for the full one when the app is back', async () => {
  const asked: boolean[] = []
  const { video } = await watching()
  const room = opened.at(-1)!
  expect(room.setPictureWanted).toHaveBeenLastCalledWith(true)
  room.setPictureWanted.mockImplementation(() => { asked.push(room.pictureSmall()) })
  expect(room.pictureSmall()).toBe(true)
  await say('away')
  expect(asked.at(-1)).toBe(true)
  await say('front')
  expect(asked.at(-1)).toBe(false)
  expect(isPictureSeen(video)).toBe(true)
  expect(room.leave).not.toHaveBeenCalled()
})

it('asks for no more detail while the picture is in the window or the app is away, though the page shows it large', async () => {
  api.getMediaToken.mockImplementation(async () => ({ token: 'jwt', wsUrl: 'wss://test', roomName: 'room', role: 'viewer', purpose: 'video', directInApp: true, nursery: { id: 'maya', displayName: 'Maya' } }))
  const { video } = await watching()
  video.getBoundingClientRect = () => ({ width: 2_000, height: 1_125 }) as DOMRect
  expect(home.detailWanted()).toBe(false)
  await say('away')
  expect(home.detailWanted()).toBe(false)
  await document.exitPictureInPicture()
  expect(home.detailWanted()).toBe(false)
  await say('front')
  expect(home.detailWanted()).toBe(true)
})

describe('once nobody can see the picture', () => {
  it('asks for none as soon as the window is closed', async () => {
    const { video } = await watching()
    const room = opened.at(-1)!
    await say('away')
    expect(room.setPictureWanted).not.toHaveBeenCalledWith(false)
    await document.exitPictureInPicture()
    expect(isPictureSeen(video)).toBe(false)
    expect(room.setPictureWanted).toHaveBeenLastCalledWith(false)
  })

  it('leaves the room, and joins nothing all night though connections drop and the Wi-Fi returns', { timeout: 30_000 }, async () => {
    const { viewer } = await watching()
    await say('away')
    await say('locked')
    await pass(5_000)
    opened.at(-1)!.events.lost()
    api.getMediaToken.mockClear()
    const before = opened.length
    await pass(10_000)
    expect(opened.every(room => room.leave.mock.calls.length > 0)).toBe(true)
    const joined = opened.length
    for (let hour = 0; hour < 8; hour++) {
      window.dispatchEvent(new Event('online'))
      await pass(HOUR)
    }
    expect(opened).toHaveLength(joined)
    expect(joined).toBe(before)
    expect(api.getMediaToken).not.toHaveBeenCalled()
    expect(native.audio.stop).not.toHaveBeenCalled()
    // No visibilitychange comes on the return.
    await say('front')
    expect(opened).toHaveLength(joined + 1)
    expect(viewer.state.value).toBe('connected')
  })

  it('leaves a working connection too, and keeps it if somebody is back within seconds', async () => {
    await watching()
    const room = opened.at(-1)!
    await say('away')
    await say('locked')
    await pass(5_000)
    await say('front')
    await pass(20_000)
    expect(room.leave).not.toHaveBeenCalled()
    await say('away')
    await pass(11_000)
    expect(room.leave).toHaveBeenCalledOnce()
    await say('front')
    expect(opened).toHaveLength(2)
  })

  it('keeps the room where its sound is the page’s own', async () => {
    native.hasAudio = false
    await watching()
    const room = opened.at(-1)!
    await say('away')
    await say('locked')
    await pass(60_000)
    expect(room.leave).not.toHaveBeenCalled()
  })

  it('tries a dropped connection at once on the return, and only once', async () => {
    api.getMediaToken.mockClear()
    await watching()
    api.getMediaToken.mockRejectedValue(new Error('no network'))
    opened.at(-1)!.events.lost()
    await pass(40_000)
    await say('away')
    api.getMediaToken.mockClear()
    api.getMediaToken.mockImplementation(async () => ({ token: 'jwt', wsUrl: 'wss://test', roomName: 'room', role: 'viewer', purpose: 'video' }))
    await say('front')
    document.dispatchEvent(new Event('visibilitychange'))
    await flushPromises()
    expect(api.getMediaToken).toHaveBeenCalledOnce()
  })

  it('does not ask for the list of nurseries every minute, and looks on the return', { timeout: 30_000 }, async () => {
    await watching()
    mount(defineComponent({ setup () { useNurseriesRefresh(() => credential.value as never); return () => null } }))
    await say('away')
    await pass(1_000)
    api.getNurseries.mockClear()
    await pass(8 * HOUR)
    expect(api.getNurseries).not.toHaveBeenCalled()
    await say('front')
    await pass(1_000)
    expect(api.getNurseries).toHaveBeenCalled()
  })

  it('tells of a change once, whoever says it first', async () => {
    await watching()
    const changed = vi.fn()
    const stop = onPageSeen(changed)
    await say('away')
    await say('front')
    document.dispatchEvent(new Event('visibilitychange'))
    expect(changed).toHaveBeenCalledTimes(2)
    stop()
  })
})
