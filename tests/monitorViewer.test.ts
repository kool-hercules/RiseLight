// @vitest-environment happy-dom
import { enableAutoUnmount, mount } from '@vue/test-utils'
import { defineComponent, ref } from 'vue'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

const platform = vi.hoisted(() => ({ name: 'ios' }))
const plugin = vi.hoisted(() => {
  let listener: ((status: unknown) => void) | null = null
  return {
    start: vi.fn(async () => ({ state: 'connecting', muted: false, nurseryPresent: false, alerting: false, accessRemoved: false })),
    stop: vi.fn(async () => undefined),
    recheck: vi.fn(async () => undefined),
    setMuted: vi.fn(async () => undefined),
    setNurseryName: vi.fn(async () => undefined),
    setTalking: vi.fn(async () => undefined),
    setBackgroundAudio: vi.fn(async () => undefined),
    setBoost: vi.fn(async () => undefined),
    setAudioMode: vi.fn(async () => undefined),
    addListener: vi.fn(async (_event: string, fn: (status: unknown) => void) => {
      listener = fn
      return { remove: vi.fn(async () => undefined) }
    }),
    emit: (status: unknown) => listener?.(status)
  }
})

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    getPlatform: () => platform.name,
    isNativePlatform: () => platform.name !== 'web',
    isPluginAvailable: (name: string) => platform.name === 'ios' && name === 'MonitorAudio'
  },
  registerPlugin: () => plugin
}))

const liveKit = vi.hoisted(() => {
  class FakeRoom {
    static last: FakeRoom | null = null
    handlers = new Map<string, ((...args: unknown[]) => void)[]>()
    remoteParticipants = new Map<string, { trackPublications: Map<string, unknown> }>()
    connect = vi.fn(async () => undefined)
    disconnect = vi.fn()
    startAudio = vi.fn(async () => undefined)
    engine = { pcManager: { close: vi.fn(async () => undefined) } }
    constructor() { FakeRoom.last = this }
    on(event: string, handler: (...args: unknown[]) => void) {
      this.handlers.set(event, [...(this.handlers.get(event) ?? []), handler])
      return this
    }
    emit(event: string, ...args: unknown[]) { for (const handler of this.handlers.get(event) ?? []) handler(...args) }
  }
  return { FakeRoom }
})

vi.mock('livekit-client', () => ({
  Room: liveKit.FakeRoom,
  RoomEvent: {
    TrackPublished: 'trackPublished',
    TrackSubscribed: 'trackSubscribed',
    TrackUnsubscribed: 'trackUnsubscribed',
    Reconnecting: 'reconnecting',
    Reconnected: 'reconnected',
    Disconnected: 'disconnected',
    ParticipantDisconnected: 'participantDisconnected',
    DataReceived: 'data',
    RoomMetadataChanged: 'metadata'
  },
  DisconnectReason: { CLIENT_INITIATED: 1 },
  Track: { Kind: { Audio: 'audio', Video: 'video' } },
  RemoteAudioTrack: class {},
  RemoteVideoTrack: class {},
  RemoteTrack: class {},
  RemoteTrackPublication: class {}
}))

const credential = ref({
  deviceId: '7837fa47-f652-44dd-8347-9b94a192692a',
  secret: 's'.repeat(43),
  role: 'owner',
  monitorId: 'monitor',
  householdId: 'home',
  displayName: 'Parent iPhone'
})
const original = { ...credential.value }
const storage = vi.hoisted(() => ({ clear: vi.fn() }))
vi.mock('../composables/useMonitorCredential', () => ({
  useMonitorCredential: () => ({
    credential,
    ready: ref(true),
    error: ref(null),
    load: async () => undefined,
    save: async (value: typeof credential.value) => { credential.value = value },
    clear: async () => { storage.clear(); credential.value = null as never }
  })
}))

const notices = vi.hoisted(() => ({ forget: vi.fn(async (): Promise<void> => undefined), unregister: vi.fn(async () => undefined), clear: vi.fn(async () => undefined), save: vi.fn(async () => true) }))
vi.mock('@capacitor/local-notifications', () => ({ LocalNotifications: { removeAllDeliveredNotifications: notices.clear } }))
vi.mock('@capacitor/push-notifications', () => ({ PushNotifications: { unregister: notices.unregister } }))
const api = vi.hoisted(() => ({
  getMediaToken: vi.fn(async () => ({ token: 'jwt', wsUrl: 'wss://test', roomName: 'room', role: 'owner', purpose: 'video' })),
  getNurseries: vi.fn(async (): Promise<unknown> => ({}))
}))
vi.mock('../utils/monitorApi', async original => ({
  ...await original<typeof import('../utils/monitorApi')>(),
  getMediaToken: api.getMediaToken,
  getNurseries: api.getNurseries,
  forgetNoticeSettings: notices.forget,
  saveNoticeSetting: notices.save,
  monitorApiBase: () => 'https://riselight.test'
}))

import type { DeviceCredential } from '../types/monitor'
import { USED_STORAGE_KEY, useNoticeSettings } from '../composables/useNoticeSettings'
import { BACKGROUND_SOUND_STORAGE_KEY, forgetRefusedDevicesForTests, useMonitorViewer } from '../composables/useMonitorViewer'
import { CONFIRM_REFUSAL_MS, useNurseries } from '../composables/useNurseries'
import { ROOM_LIMIT_MS } from '../utils/inLimit'
import { MonitorApiError } from '../utils/monitorApi'
import { dbToGain, LISTEN_BOOST_DB, ROOM_BOOSTS_STORAGE_KEY, setRoomBoost } from '../utils/listenBoost'
import { createSoundEvidence, MICROPHONE_WINDOW_MS } from '../utils/soundEvidence'
import { CAPTURE_TOPIC, encodeCapture } from '../utils/nurseryStatus'
import { encodeTalk, TALK_TOPIC } from '../utils/talk/talkMessages'
import { NURSERY_NOT_FOUND } from '../types/monitor'

// A viewer left over from another test would answer the shared nursery list too.
enableAutoUnmount(afterEach)

const mountViewer = (options?: Parameters<typeof useMonitorViewer>[0]) => {
  let viewer!: ReturnType<typeof useMonitorViewer>
  const wrapper = mount(defineComponent({ setup() { viewer = useMonitorViewer(options); return () => null } }))
  return { viewer, wrapper }
}
/** Refused now, and again on the second look, seconds later. */
const refuse = async (viewer: ReturnType<typeof useMonitorViewer>, connect = () => viewer.connect()) => {
  vi.useFakeTimers()
  try {
    for (const _ of [1, 2]) api.getMediaToken.mockRejectedValueOnce(new MonitorApiError(401, 'Device authorization failed'))
    await connect()
    expect(viewer.state.value).toBe('reconnecting')
    await vi.advanceTimersByTimeAsync(CONFIRM_REFUSAL_MS)
  } finally {
    vi.useRealTimers()
  }
}
const publication = (kind: 'audio' | 'video') => ({ kind, setSubscribed: vi.fn(async () => undefined) })

describe('parent viewer on native iOS', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    forgetRefusedDevicesForTests()
    localStorage.clear()
    credential.value = { ...original }
    platform.name = 'ios'
    liveKit.FakeRoom.last = null
  })

  it('joins as the video connection without auto-subscribing, and hands audio to the native plugin', async () => {
    const { viewer } = mountViewer()
    await viewer.connect()
    const room = liveKit.FakeRoom.last!

    expect(api.getMediaToken).toHaveBeenCalledWith(credential.value, 'video')
    expect(room.connect).toHaveBeenCalledWith('wss://test', 'jwt', { autoSubscribe: false })
    expect(plugin.start).toHaveBeenCalledWith({
      apiBase: 'https://riselight.test', deviceId: credential.value.deviceId, secret: credential.value.secret
    })

    const video = publication('video')
    const audio = publication('audio')
    room.emit('trackPublished', video)
    room.emit('trackPublished', audio)
    expect(video.setSubscribed).toHaveBeenCalledWith(true)
    expect(audio.setSubscribed).not.toHaveBeenCalled()
  })

  it('never plays an audio track in the web view, even if one arrives', async () => {
    const { viewer } = mountViewer()
    await viewer.connect()
    const element = document.createElement('audio')
    viewer.setAudioElement(element)
    const audio = publication('audio')
    const track = { kind: 'audio', attach: vi.fn(), detach: vi.fn() }
    liveKit.FakeRoom.last!.emit('trackSubscribed', track, audio)
    expect(audio.setSubscribed).toHaveBeenCalledWith(false)
    expect(track.attach).not.toHaveBeenCalled()
  })

  it('does not restart the picture when the page is redrawn with the same video element', async () => {
    const { viewer } = mountViewer()
    await viewer.connect()
    const element = document.createElement('video')
    viewer.setVideoElement(element)
    const track = { kind: 'video', attach: vi.fn(), detach: vi.fn() }
    liveKit.FakeRoom.last!.emit('trackSubscribed', track)
    viewer.setVideoElement(element)
    expect(track.attach.mock.calls).toEqual([[element]])
    expect(track.detach).not.toHaveBeenCalled()
    const next = document.createElement('video')
    viewer.setVideoElement(next)
    expect(track.detach.mock.calls).toEqual([[element]])
    expect(track.attach).toHaveBeenLastCalledWith(next)
  })

  it('has the app hush the room while the parent talks, which is not their choice to mute it', async () => {
    const { viewer } = mountViewer({ nursery: { id: 'maya', displayName: 'Maya' } })
    plugin.setMuted.mockClear()
    viewer.hush(true)
    expect(plugin.setTalking).toHaveBeenLastCalledWith({ talking: true, nurseryId: 'maya' })
    expect(await viewer.soundLevel()).toBeNull()
    viewer.hush(false)
    expect(plugin.setTalking).toHaveBeenLastCalledWith({ talking: false, nurseryId: 'maya' })
    expect(plugin.setMuted).not.toHaveBeenCalled()
    expect(viewer.muted.value).toBe(false)
  })

  it('says who talks to the room as the app does, and never of another room', async () => {
    api.getMediaToken.mockResolvedValueOnce({ token: 'jwt', wsUrl: 'wss://test', roomName: 'room', role: 'owner', purpose: 'video', nursery: { id: 'maya', displayName: 'Maya' } } as never)
    const { viewer } = mountViewer({ nursery: { id: 'maya', displayName: 'Maya' } })
    plugin.start.mockClear()
    await viewer.connect()
    await vi.waitFor(() => expect(plugin.start).toHaveBeenCalled())
    const report = (values: Record<string, unknown>): void => plugin.emit({ state: 'connected', muted: false, nurseryPresent: true, alerting: false, accessRemoved: false, nurseryId: 'maya', alongside: true, ...values })
    report({ talks: 'someone' })
    expect(viewer.talks.value).toBe('someone')
    report({ talks: 'you' })
    expect(viewer.talks.value).toBe('you')
    report({ talks: 'someone', nurseryId: 'leo' })
    expect(viewer.talks.value).toBe('you')
    report({})
    expect(viewer.talks.value).toBeNull()
  })

  describe('a picture that arrives but is not shown', () => {
    // As WebKit's element behaves then: it plays, and has nothing to show.
    const stuck = async ({ arrives = true, shows = false, cured = false } = {}) => {
      vi.useFakeTimers()
      onTestFinished(() => { vi.useRealTimers() })
      const { viewer, wrapper } = mountViewer()
      await viewer.connect()
      const element = document.createElement('video')
      const stream = {}
      const state = { bytes: 0, frames: 0, shows, attached: [] as unknown[] }
      let source: unknown = stream
      Object.defineProperties(element, {
        srcObject: { get: () => source, set: value => { source = value; state.attached.push(value); if (value && cured) state.shows = true } },
        readyState: { get: () => state.shows ? 4 : 0 }, videoWidth: { get: () => state.shows ? 640 : 0 }, paused: { get: () => false },
        getVideoPlaybackQuality: { value: () => ({ totalVideoFrames: state.shows ? state.frames += 5 : 0 }) },
        play: { value: vi.fn(async () => undefined) }
      })
      viewer.setVideoElement(element)
      const track = (): object => ({ kind: 'video', attach: vi.fn(), detach: vi.fn(), getReceiverStats: async () => ({ bytesReceived: arrives ? state.bytes += 100 : state.bytes }) })
      const room = liveKit.FakeRoom.last!
      room.emit('trackSubscribed', track())
      return { viewer, wrapper, room, element, stream, state, track }
    }

    it('is attached again once by itself, and is Live only after 1.5 seconds of new frames', async () => {
      const { viewer, room, stream, state } = await stuck({ cured: true })
      await vi.advanceTimersByTimeAsync(4_500)
      expect(state.attached).toEqual([])
      await vi.advanceTimersByTimeAsync(2_500)
      expect(state.attached).toEqual([null, stream])
      // Frames since a second at most: not proof enough yet.
      expect(viewer.picture.value).not.toBe('moving')
      await vi.advanceTimersByTimeAsync(4_000)
      expect(viewer.picture.value).toBe('moving')
      expect(state.attached).toHaveLength(2)
      expect(room.connect).toHaveBeenCalledTimes(1)
      expect(room.disconnect).not.toHaveBeenCalled()
      expect(api.getMediaToken).toHaveBeenCalledTimes(1)
    })

    it('never goes round and round, but each tap on Try again attaches it', async () => {
      const { viewer, stream, state } = await stuck()
      await vi.advanceTimersByTimeAsync(120_000)
      expect(state.attached).toEqual([null, stream])
      expect(viewer.picture.value).toBe('missing')
      viewer.retryPicture()
      viewer.retryPicture()
      await vi.advanceTimersByTimeAsync(60_000)
      expect(state.attached).toHaveLength(6)
      expect(viewer.picture.value).toBe('missing')
    })

    it('has another go for the next track only', async () => {
      const { room, state, track } = await stuck()
      await vi.advanceTimersByTimeAsync(20_000)
      room.emit('trackSubscribed', track())
      await vi.advanceTimersByTimeAsync(60_000)
      expect(state.attached).toHaveLength(4)
    })

    it('is left alone while no frames arrive, while one is shown, and once the viewer is gone', async () => {
      const silent = await stuck({ arrives: false })
      await vi.advanceTimersByTimeAsync(60_000)
      expect(silent.state.attached).toEqual([])
      const fine = await stuck({ shows: true })
      await vi.advanceTimersByTimeAsync(60_000)
      expect(fine.state.attached).toEqual([])
      fine.viewer.retryPicture()
      expect(fine.state.attached).toEqual([])
      expect(fine.element.play).toHaveBeenCalled()
      const left = await stuck()
      await vi.advanceTimersByTimeAsync(5_200)
      left.wrapper.unmount()
      const before = left.state.attached.filter(Boolean).length
      await vi.advanceTimersByTimeAsync(20_000)
      expect(left.state.attached.filter(Boolean)).toHaveLength(before)
    })
  })

  it('drives mute through the native plugin and follows the muted state native reports', async () => {
    const { viewer } = mountViewer()
    await viewer.connect()
    viewer.setMuted(true)
    expect(plugin.setMuted).toHaveBeenCalledWith({ muted: true })
    plugin.emit({ state: 'connected', muted: false, nurseryPresent: true, alerting: false, accessRemoved: false })
    expect(viewer.muted.value).toBe(false)
  })

  it('stops everything when native audio reports access removed, without reconnecting', async () => {
    vi.useFakeTimers()
    try {
      const { viewer } = mountViewer()
      await viewer.connect()
      const room = liveKit.FakeRoom.last!
      plugin.emit({ state: 'stopped', muted: false, nurseryPresent: false, alerting: false, accessRemoved: true })

      expect(viewer.state.value).toBe('error')
      expect(viewer.error.value).toBe('This device no longer has access to the monitor')
      expect(room.disconnect).toHaveBeenCalled()
      expect(plugin.stop).toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(60_000)
      expect(api.getMediaToken).toHaveBeenCalledTimes(1)
      expect(viewer.nativeAudioStopped.value).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  describe('after the server refused the link before this one', () => {
    const NEW = { ...original, deviceId: 'linked-again', secret: 'n'.repeat(43) }
    // As the app does: any setting makes it say again what it remembers.
    const remembers = (refusedDeviceId: string) => {
      const status = { state: 'stopped', muted: false, nurseryPresent: false, alerting: false, accessRemoved: true, refusedDeviceId }
      plugin.setBackgroundAudio.mockImplementationOnce(async () => { plugin.emit(status); return undefined })
    }

    it('opens the rooms with the new link, whatever the app still remembers of the old one', async () => {
      credential.value = NEW
      remembers(original.deviceId)
      const { viewer } = mountViewer()
      await viewer.connect()
      await vi.waitFor(() => expect(plugin.start).toHaveBeenCalledWith(expect.objectContaining({ deviceId: NEW.deviceId })))
      expect(viewer.state.value).toBe('connected')
      expect(viewer.error.value).toBeNull()
    })

    it('still ends when the app says that the new link itself is refused', async () => {
      credential.value = NEW
      remembers(NEW.deviceId)
      const { viewer } = mountViewer()
      await viewer.connect()
      await vi.waitFor(() => expect(viewer.error.value).toBe(viewer.accessRemovedMessage))
      expect(plugin.start).not.toHaveBeenCalled()
    })
  })

  it('opens again once the server lets the phone in after all, and tells the app so once', async () => {
    const { viewer } = mountViewer()
    await refuse(viewer)
    expect(viewer.error.value).toBe(viewer.accessRemovedMessage)
    plugin.start.mockClear()
    await viewer.readmit()
    expect(viewer.state.value).toBe('connected')
    await vi.waitFor(() => expect(plugin.start).toHaveBeenCalledWith(expect.objectContaining({ deviceId: original.deviceId, readmitted: true })))
    await viewer.enableAudio()
    expect(plugin.start).toHaveBeenLastCalledWith(expect.not.objectContaining({ readmitted: true }))
  })

  it('needs two refusals again after the server has let the phone in', async () => {
    const { viewer } = mountViewer()
    await refuse(viewer)
    expect(viewer.error.value).toBe(viewer.accessRemovedMessage)
    api.getMediaToken.mockRejectedValueOnce(new MonitorApiError(401, 'Device authorization failed'))
    await viewer.readmit()
    expect(viewer.state.value).toBe('reconnecting')
    expect(viewer.error.value).toBeNull()
  })

  it('stays stopped when a request already in flight fails after access was removed', async () => {
    vi.useFakeTimers()
    try {
      let failPending!: (cause: Error) => void
      api.getMediaToken.mockImplementationOnce(() => new Promise((_, reject) => { failPending = reject }))
      const { viewer } = mountViewer()
      const pending = viewer.connect()
      await vi.advanceTimersByTimeAsync(0)
      plugin.emit({ state: 'stopped', muted: false, nurseryPresent: false, alerting: false, accessRemoved: true })
      failPending(new Error('network down'))
      await pending

      expect(viewer.state.value).toBe('error')
      expect(viewer.error.value).toBe('This device no longer has access to the monitor')
      await vi.advanceTimersByTimeAsync(60_000)
      expect(api.getMediaToken).toHaveBeenCalledTimes(1)
      await viewer.connect()
      expect(api.getMediaToken).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not let a superseded request hide a refusal of the current credential', async () => {
    useNurseries().forget()
    let refusePending!: (cause: Error) => void
    api.getMediaToken.mockImplementationOnce(() => new Promise((_, reject) => { refusePending = reject }))
    const { viewer } = mountViewer()
    const first = viewer.connect()
    await new Promise(resolve => setTimeout(resolve, 0))
    await viewer.connect()
    expect(viewer.state.value).toBe('connected')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] })
    onTestFinished(() => { vi.useRealTimers() })
    const lists = api.getNurseries.getMockImplementation()!
    onTestFinished(() => { api.getNurseries.mockImplementation(lists) })
    api.getNurseries.mockRejectedValue(new MonitorApiError(401, 'no'))
    refusePending(new MonitorApiError(401, 'Device authorization failed'))
    await first
    // What plays goes on until the second look.
    expect(viewer.state.value).toBe('connected')
    await vi.advanceTimersByTimeAsync(CONFIRM_REFUSAL_MS + 40_000)
    // Native runs, and is asked to look for itself.
    expect(plugin.recheck).toHaveBeenCalled()
    plugin.emit({ state: 'stopped', muted: false, nurseryPresent: false, alerting: false, accessRemoved: true })
    expect(viewer.state.value).toBe('error')
    expect(viewer.error.value).toBe('This device no longer has access to the monitor')
    expect(plugin.stop).toHaveBeenCalled()
  })

  it('never restarts a refused device, even after leaving and reopening the monitor', async () => {
    const { viewer, wrapper } = mountViewer()
    await refuse(viewer)
    expect(viewer.state.value).toBe('error')
    wrapper.unmount()
    vi.clearAllMocks()

    const reopened = mountViewer().viewer
    await reopened.connect()
    await reopened.enableAudio()
    expect(reopened.state.value).toBe('error')
    expect(plugin.start).not.toHaveBeenCalled()
    expect(api.getMediaToken).not.toHaveBeenCalled()
  })

  it('shows Listen and an audio-unavailable reason when native audio fails to start, and retries on Listen', async () => {
    plugin.start.mockRejectedValueOnce(new Error('apiBase (https), deviceId and secret are required'))
    const { viewer } = mountViewer()
    await viewer.connect()
    await vi.waitFor(() => expect(viewer.nativeError.value).toContain('apiBase'))
    expect(viewer.nativeAudioStopped.value).toBe(true)
    await viewer.enableAudio()
    expect(plugin.start).toHaveBeenCalledTimes(2)
    expect(viewer.nativeError.value).toBeNull()
  })

  it.each([
    ['the room itself', () => undefined],
    ['no network, then the room', () => api.getMediaToken.mockRejectedValueOnce(new TypeError('no network'))]
  ])('keeps the family after one refusal, when the next answer is %s', async (_what, then) => {
    vi.useFakeTimers()
    onTestFinished(() => { vi.useRealTimers() })
    const { viewer } = mountViewer()
    for (let time = 0; time < 2; time++) {
      api.getMediaToken.mockRejectedValueOnce(new MonitorApiError(401, 'no'))
      then()
      await viewer.connect()
      expect(viewer.state.value).toBe('reconnecting')
      expect(viewer.error.value).toBeNull()
      await vi.advanceTimersByTimeAsync(CONFIRM_REFUSAL_MS + 5_000)
      // The second time around it is a first refusal again.
      expect(viewer.state.value).toBe('connected')
    }
    expect(viewer.credential.value).not.toBeNull()
  })

  it('stops native audio too when the video token is refused', async () => {
    const { viewer } = mountViewer()
    await refuse(viewer)
    expect(viewer.state.value).toBe('error')
    expect(plugin.stop).toHaveBeenCalled()
  })

  it('offers Listen after a native stop, and does not restart audio on its own', async () => {
    const { viewer } = mountViewer()
    await viewer.connect()
    plugin.emit({ state: 'stopped', muted: false, nurseryPresent: false, alerting: false, accessRemoved: false })
    expect(viewer.nativeAudioStopped.value).toBe(true)
    await viewer.connect()
    expect(plugin.start).toHaveBeenCalledTimes(1)
    await viewer.enableAudio()
    expect(plugin.start).toHaveBeenCalledTimes(2)
  })

  it('defaults Background sound on, and tells native before it starts', async () => {
    const { viewer } = mountViewer()
    expect(viewer.backgroundSound.value).toBe(true)
    await viewer.connect()
    expect(plugin.setBackgroundAudio).toHaveBeenCalledWith({ enabled: true })
    expect(plugin.setBackgroundAudio.mock.invocationCallOrder[0]).toBeLessThan(plugin.start.mock.invocationCallOrder[0])
  })

  it('sends the saved Background sound choice before start', async () => {
    localStorage.setItem(BACKGROUND_SOUND_STORAGE_KEY, '0')
    const { viewer } = mountViewer()
    expect(viewer.backgroundSound.value).toBe(false)
    await viewer.connect()
    expect(plugin.setBackgroundAudio).toHaveBeenCalledWith({ enabled: false })
    expect(plugin.setBackgroundAudio.mock.invocationCallOrder[0]).toBeLessThan(plugin.start.mock.invocationCallOrder[0])
  })

  it('applies and persists every Background sound change, and survives a remount', async () => {
    const first = mountViewer()
    await first.viewer.connect()
    plugin.setBackgroundAudio.mockClear()
    first.viewer.setBackgroundSound(false)
    expect(plugin.setBackgroundAudio).toHaveBeenLastCalledWith({ enabled: false })
    expect(localStorage.getItem(BACKGROUND_SOUND_STORAGE_KEY)).toBe('0')
    first.viewer.setBackgroundSound(true)
    expect(plugin.setBackgroundAudio).toHaveBeenLastCalledWith({ enabled: true })
    expect(localStorage.getItem(BACKGROUND_SOUND_STORAGE_KEY)).toBe('1')
    first.viewer.setBackgroundSound(false)
    first.wrapper.unmount()

    expect(mountViewer().viewer.backgroundSound.value).toBe(false)
  })

  it('still starts audio if the Background sound call fails, and when storage throws', async () => {
    plugin.setBackgroundAudio.mockRejectedValueOnce(new Error('nope'))
    const getItem = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('denied') })
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('denied') })
    try {
      const { viewer } = mountViewer()
      expect(viewer.backgroundSound.value).toBe(true)
      await viewer.connect()
      expect(plugin.start).toHaveBeenCalledTimes(1)
      viewer.setBackgroundSound(false)
      expect(viewer.backgroundSound.value).toBe(false)
    } finally {
      getItem.mockRestore()
      setItem.mockRestore()
    }
  })

  it('leave stops native audio before clearing the credential, and stops retrying', async () => {
    vi.useFakeTimers()
    try {
      const { viewer } = mountViewer()
      await viewer.connect()
      await viewer.leave()
      expect(viewer.credential.value).toBeNull()
      expect(plugin.stop.mock.invocationCallOrder[0]).toBeLessThan(storage.clear.mock.invocationCallOrder[0])
      await vi.advanceTimersByTimeAsync(60_000)
      expect(api.getMediaToken).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('has our server forget its alerts while it still knows this phone, and leaves also when that fails', async () => {
    // It has chosen some.
    onTestFinished(() => localStorage.clear())
    for (const fails of [false, true]) {
      credential.value = { ...original }
      localStorage.setItem(USED_STORAGE_KEY, original.deviceId)
      storage.clear.mockClear()
      notices.forget.mockReset().mockImplementation(async () => { if (fails) throw new MonitorApiError(503, 'no table yet') })
      const { viewer } = mountViewer()
      await viewer.connect()
      await viewer.leave()
      expect(notices.forget.mock.calls).toEqual([[original, expect.anything()]])
      expect(notices.forget.mock.invocationCallOrder[0]).toBeLessThan(storage.clear.mock.invocationCallOrder[0])
      expect(viewer.credential.value).toBeNull()
    }
    expect(notices.unregister).toHaveBeenCalledTimes(1)
  })

  it('takes its notifications off the lock screen once it has left, and not if that fails', async () => {
    onTestFinished(() => localStorage.clear())
    localStorage.setItem(USED_STORAGE_KEY, original.deviceId)
    notices.clear.mockClear()
    const { viewer } = mountViewer()
    await viewer.connect()
    storage.clear.mockImplementationOnce(() => { throw new Error('storage locked') })
    await expect(viewer.leave()).rejects.toThrow('storage locked')
    await new Promise(resolve => setTimeout(resolve, 20))
    // One of lost sound may still be true.
    expect(notices.clear).not.toHaveBeenCalled()
    await viewer.leave()
    await vi.waitFor(() => expect(notices.clear).toHaveBeenCalledTimes(1))
  })

  it('starts native audio again for a new family after leaving', async () => {
    const { viewer } = mountViewer()
    await viewer.connect()
    await viewer.leave()
    const next = { ...original, role: 'viewer' as const, deviceId: '11111111-2222-4333-8444-555555555555', secret: 'n'.repeat(43) }
    await viewer.saveCredential(next)
    await viewer.connect()
    expect(plugin.start).toHaveBeenCalledTimes(2)
    expect(plugin.start).toHaveBeenLastCalledWith({ apiBase: 'https://riselight.test', deviceId: next.deviceId, secret: next.secret })
  })

  it('watches again and reports the failure if the stored secret could not be removed', async () => {
    const { viewer } = mountViewer()
    await viewer.connect()
    const first = liveKit.FakeRoom.last
    storage.clear.mockImplementationOnce(() => { throw new Error('storage locked') })
    await expect(viewer.leave()).rejects.toThrow('storage locked')
    expect(viewer.credential.value).not.toBeNull()
    await vi.waitFor(() => expect(liveKit.FakeRoom.last).not.toBe(first))
    expect(liveKit.FakeRoom.last!.connect).toHaveBeenCalled()
    // Native audio, stopped for the leave, starts again too.
    await vi.waitFor(() => expect(plugin.start).toHaveBeenCalledTimes(2))
    // And it may choose alerts again.
    expect(await useNoticeSettings(() => original as DeviceCredential).choose('a', 'off')).toBe(true)
  })

  it('leave from the access-removed state clears the credential and resets state', async () => {
    const { viewer } = mountViewer()
    await refuse(viewer)
    expect(viewer.state.value).toBe('error')
    await viewer.leave()
    expect(viewer.credential.value).toBeNull()
    expect(viewer.state.value).toBe('disabled')
    expect(viewer.error.value).toBeNull()
  })

  it('never starts native audio after leaving while the Background sound call is in flight', async () => {
    let release!: () => void
    plugin.setBackgroundAudio.mockImplementationOnce(() => new Promise<undefined>(resolve => { release = () => resolve(undefined) }))
    const { viewer } = mountViewer()
    await viewer.connect()
    await viewer.leave()
    release()
    await vi.waitFor(() => expect(plugin.stop).toHaveBeenCalled())
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(plugin.start).not.toHaveBeenCalled()
  })

  it('never starts native audio after unmounting while the Background sound call is in flight', async () => {
    let release!: () => void
    plugin.setBackgroundAudio.mockImplementationOnce(() => new Promise<undefined>(resolve => { release = () => resolve(undefined) }))
    const { viewer, wrapper } = mountViewer()
    await viewer.connect()
    wrapper.unmount()
    release()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(plugin.start).not.toHaveBeenCalled()
  })

  it('stops native audio when leaving the monitor', async () => {
    const { viewer, wrapper } = mountViewer()
    await viewer.connect()
    wrapper.unmount()
    expect(plugin.stop).toHaveBeenCalled()
  })
})

describe('news from the nursery', () => {
  const connected = async () => {
    platform.name = 'web'
    api.getMediaToken.mockResolvedValueOnce({ token: 'jwt', wsUrl: 'wss://test', roomName: 'room', role: 'owner', purpose: 'video', nursery: { id: 'leo', displayName: 'Leo' } } as never)
    const { viewer } = mountViewer()
    await viewer.connect()
    return { viewer, room: liveKit.FakeRoom.last! }
  }

  it('knows the camera needs permission, until that nursery leaves', async () => {
    const { viewer, room } = await connected()
    room.emit('data', encodeCapture('ask'), undefined, undefined, 'something-else')
    expect(viewer.nurseryCapture.value).toBeNull()
    room.emit('data', encodeCapture('blocked'), undefined, undefined, CAPTURE_TOPIC)
    expect(viewer.nurseryCapture.value).toBe('blocked')
    room.emit('participantDisconnected')
    expect(viewer.nurseryCapture.value).toBeNull()
    room.emit('data', encodeCapture('failed'), undefined, undefined, CAPTURE_TOPIC)
    expect(viewer.nurseryCapture.value).toBe('failed')
    room.emit('data', encodeCapture('ready'), undefined, undefined, CAPTURE_TOPIC)
    expect(viewer.nurseryCapture.value).toBeNull()
  })

  it('takes a new name while watching', async () => {
    const { viewer, room } = await connected()
    room.emit('metadata', JSON.stringify({ displayName: 'Zoe' }))
    expect(viewer.nurseryName.value).toBe('Zoe')
    room.emit('metadata', 'not ours')
    expect(viewer.nurseryName.value).toBe('Zoe')
  })
})

describe('parent viewer on the web', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    forgetRefusedDevicesForTests()
    credential.value = { ...original }
    platform.name = 'web'
  })

  it('keeps auto-subscribing to audio and video and never touches the native plugin', async () => {
    const { viewer } = mountViewer()
    await viewer.connect()
    expect(liveKit.FakeRoom.last!.connect).toHaveBeenCalledWith('wss://test', 'jwt', { autoSubscribe: true })
    expect(plugin.start).not.toHaveBeenCalled()
    viewer.setMuted(true)
    expect(plugin.setMuted).not.toHaveBeenCalled()
    viewer.setBackgroundSound(false)
    expect(plugin.setBackgroundAudio).not.toHaveBeenCalled()
  })

  it('closes the unused peer connection of an attempt that never reached the server, and of no other', async () => {
    const connect = vi.spyOn(liveKit.FakeRoom.prototype, 'on')
    onTestFinished(() => connect.mockRestore())
    const { viewer } = mountViewer()
    await viewer.connect()
    expect(liveKit.FakeRoom.last!.engine.pcManager.close).not.toHaveBeenCalled()

    connect.mockImplementation(function (this: InstanceType<typeof liveKit.FakeRoom>) {
      this.connect.mockRejectedValue(new Error('could not establish signal connection'))
      return this
    })
    await viewer.connect()
    await vi.waitFor(() => expect(liveKit.FakeRoom.last!.engine.pcManager.close).toHaveBeenCalledTimes(1))
  })

  it('gives up a room that LiveKit never opens, and opens only one more', async () => {
    vi.useFakeTimers()
    const on = vi.spyOn(liveKit.FakeRoom.prototype, 'on')
    onTestFinished(() => { on.mockRestore(); vi.useRealTimers() })
    let open!: () => void
    on.mockImplementationOnce(function (this: InstanceType<typeof liveKit.FakeRoom>) {
      this.connect.mockReturnValue(new Promise(resolve => { open = () => resolve(undefined) }))
      return this
    })
    const { viewer } = mountViewer()
    void viewer.connect()
    await vi.advanceTimersByTimeAsync(ROOM_LIMIT_MS - 100)
    const first = liveKit.FakeRoom.last!
    expect(first.disconnect).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(200)
    expect(first.disconnect).toHaveBeenCalled()
    expect(viewer.state.value).toBe('reconnecting')
    await vi.advanceTimersByTimeAsync(1_000)
    const second = liveKit.FakeRoom.last!
    expect(second).not.toBe(first)
    open()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(liveKit.FakeRoom.last).toBe(second)
    expect(second.disconnect).not.toHaveBeenCalled()
    expect(viewer.state.value).toBe('connected')
  })

  it('leave disconnects the room and clears the credential without touching the native plugin', async () => {
    const { viewer } = mountViewer()
    await viewer.connect()
    const room = liveKit.FakeRoom.last!
    await viewer.leave()
    expect(room.disconnect).toHaveBeenCalled()
    expect(viewer.credential.value).toBeNull()
    expect(plugin.stop).not.toHaveBeenCalled()
    expect(plugin.start).not.toHaveBeenCalled()
  })
})

describe('parent viewer on the web: listening boost', () => {
  class FakeParam {
    value = 1
    setTargetAtTime = vi.fn((value: number) => { this.value = value })
  }
  class FakeNode {
    connected: unknown[] = []
    disconnected = false
    connect(target: unknown) { this.connected.push(target); return target }
    disconnect() { this.disconnected = true }
  }
  class FakeGain extends FakeNode { gain = new FakeParam() }
  class FakeCompressor extends FakeNode {
    threshold = new FakeParam(); knee = new FakeParam(); ratio = new FakeParam(); attack = new FakeParam(); release = new FakeParam()
  }
  class FakeShaper extends FakeNode { curve: Float32Array | null = null; oversample = 'none' }
  class FakeContext {
    static created: FakeContext[] = []
    static startState: AudioContextState = 'running'
    static loudness = 0.1
    state: AudioContextState = FakeContext.startState
    /** Set it to hold the clock still. */
    clock: number | null = null
    get currentTime() { return this.clock ?? performance.now() / 1_000 }
    set currentTime(at: number) { this.clock = at }
    destination = new FakeNode()
    onstatechange: (() => void) | null = null
    gains: FakeGain[] = []
    sources: FakeNode[] = []
    suspend = vi.fn(async () => undefined)
    resume = vi.fn(async () => { if (FakeContext.startState === 'running') this.state = 'running' })
    close = vi.fn(async () => { this.state = 'closed' })
    constructor() { FakeContext.created.push(this) }
    createMediaStreamSource() { const node = new FakeNode(); this.sources.push(node); return node }
    createGain() { const node = new FakeGain(); this.gains.push(node); return node }
    createDynamicsCompressor() { return new FakeCompressor() }
    createWaveShaper() { return new FakeShaper() }
    createAnalyser() { return Object.assign(new FakeNode(), { fftSize: 0, getFloatTimeDomainData: (samples: Float32Array) => samples.fill(FakeContext.loudness) }) }
  }

  const audioTrack = () => ({ kind: 'audio', mediaStreamTrack: {}, attach: vi.fn(), detach: vi.fn(), getReceiverStats: async () => ({ bytesReceived: 1 }) })
  const element = () => {
    const audio = document.createElement('audio')
    audio.play = vi.fn(async () => undefined)
    return audio
  }
  const boostGain = (context: FakeContext) => context.gains[0].gain.value
  const muteGain = (context: FakeContext) => context.gains[1].gain.value

  beforeEach(() => {
    vi.clearAllMocks()
    forgetRefusedDevicesForTests()
    localStorage.clear()
    credential.value = { ...original }
    platform.name = 'web'
    FakeContext.created = []
    FakeContext.startState = 'running'
    FakeContext.loudness = 0.1
    vi.stubGlobal('AudioContext', FakeContext)
    vi.stubGlobal('MediaStream', class { constructor(public tracks: unknown[]) {} })
  })

  const maya = { id: 'maya', displayName: 'Maya' }
  const leo = { id: 'leo', displayName: 'Leo' }
  const listen = async (options?: Parameters<typeof mountViewer>[0]) => {
    const mounted = mountViewer(options)
    if (options?.nursery) api.getMediaToken.mockResolvedValueOnce({ token: 'jwt', wsUrl: 'wss://test', roomName: 'room', role: 'owner', purpose: 'video', nursery: options.nursery } as never)
    const audio = element()
    mounted.viewer.setAudioElement(audio)
    await mounted.viewer.connect()
    const track = audioTrack()
    liveKit.FakeRoom.last!.emit('trackSubscribed', track, publication('audio'))
    await Promise.resolve()
    await Promise.resolve()
    return { ...mounted, audio, track, context: FakeContext.created.at(-1)! }
  }

  it('plays through the boost graph at Louder (+24 dB) by default, with the element silenced', async () => {
    const { viewer, audio, context } = await listen()
    expect(boostGain(context)).toBeCloseTo(10 ** (24 / 20))
    expect(muteGain(context)).toBe(1)
    expect(context.sources[0].connected[0]).toBe(context.gains[0])
    expect(audio.muted).toBe(true)
    expect(audio.volume).toBe(0)
    expect(viewer.audioBlocked.value).toBe(false)
  })

  it('applies a change at once, keeps it for this room, and leaves the connection alone', async () => {
    const { viewer, context, wrapper } = await listen({ nursery: maya })
    const room = liveKit.FakeRoom.last
    setRoomBoost('maya', 'max')
    expect(boostGain(context)).toBeCloseTo(10 ** (36 / 20))
    setRoomBoost('maya', 'normal')
    expect(boostGain(context)).toBe(1)
    // The lowest is still as loud as it was sent, and no mute.
    expect(muteGain(context)).toBe(1)
    expect(viewer.muted.value).toBe(false)
    expect(liveKit.FakeRoom.last).toBe(room)
    expect(context.sources).toHaveLength(1)
    expect(plugin.setBoost).not.toHaveBeenCalled()
    wrapper.unmount()
    expect(context.close).toHaveBeenCalled()
    // By its ID, whatever it is called now.
    const renamed = await listen({ nursery: { ...maya, displayName: 'Nursery' } })
    expect(boostGain(renamed.context)).toBe(1)
    renamed.wrapper.unmount()
    expect(boostGain((await listen({ nursery: leo })).context)).toBeCloseTo(10 ** (24 / 20))
  })

  it('changes one of two rooms without touching the other, and plays both through one limiter', async () => {
    const one = await listen({ nursery: maya })
    const two = await listen({ nursery: leo })
    expect(two.context).toBe(one.context)
    const [mayasGain, mayasMute, mix, leosGain, leosMute] = one.context.gains
    expect(one.context.gains).toHaveLength(5)
    expect(mayasMute.connected).toEqual(leosMute.connected)
    expect(mix.connected[0]).toMatchObject({ connected: [one.context.destination] })
    setRoomBoost('maya', 'max')
    expect(mayasGain.gain.value).toBeCloseTo(10 ** (36 / 20))
    for (const { gain } of [mayasMute, mix, leosGain, leosMute]) expect(gain.setTargetAtTime).not.toHaveBeenCalled()
    setRoomBoost('leo', 'normal')
    expect(leosGain.gain.value).toBe(1)
    expect(mayasGain.gain.setTargetAtTime).toHaveBeenCalledTimes(1)
    // One room closing leaves the other's way to the speaker alone.
    two.wrapper.unmount()
    expect([mayasGain, mayasMute, mix].map(node => node.disconnected)).toEqual([false, false, false])
  })

  it.each(['normal', 'max'] as const)('measures what arrived, not what is heard, at %s', async boost => {
    localStorage.setItem(ROOM_BOOSTS_STORAGE_KEY, JSON.stringify({ maya: boost }))
    const { viewer, context } = await listen({ nursery: maya })
    expect(boostGain(context)).toBeCloseTo(dbToGain(LISTEN_BOOST_DB[boost]))
    for (const loudness of [0, 0.00001, 0.1, 1]) {
      FakeContext.loudness = loudness
      expect((await viewer.soundReceived())?.peak).toBeCloseTo(loudness)
    }
    // Taken from the nursery's stream itself, before the volume.
    expect(context.sources[0].connected).toHaveLength(2)
    expect(context.sources[0].connected[1]).toHaveProperty('fftSize')
    for (const gain of context.gains) expect(gain.connected.some(node => Object.hasOwn(node as object, 'fftSize'))).toBe(false)
  })

  it('mutes through the graph, never by unmuting the element', async () => {
    const { viewer, audio, context } = await listen()
    viewer.setMuted(true)
    expect(muteGain(context)).toBe(0)
    viewer.setMuted(false)
    expect(muteGain(context)).toBe(1)
    expect(audio.muted).toBe(true)
  })

  it('shows Listen while iOS keeps the context suspended, and resumes it on tap', async () => {
    FakeContext.startState = 'suspended'
    const { viewer, context } = await listen()
    expect(viewer.audioBlocked.value).toBe(true)
    FakeContext.startState = 'running'
    await viewer.enableAudio()
    expect(context.resume).toHaveBeenCalled()
    expect(viewer.audioBlocked.value).toBe(false)
    // A call interrupts it later: Listen comes back.
    context.state = 'interrupted' as AudioContextState
    context.onstatechange?.()
    expect(viewer.audioBlocked.value).toBe(true)
  })

  it('notices sound taken away with no word from the phone, when it next looks or the page returns', async () => {
    const { viewer, context } = await listen()
    FakeContext.startState = 'suspended'
    context.state = 'interrupted' as AudioContextState
    await viewer.soundReceived()
    expect(viewer.audioBlocked.value).toBe(true)
    context.state = 'running'
    // Its clock has to be seen moving first.
    await vi.waitFor(async () => { await viewer.soundReceived(); expect(viewer.audioBlocked.value).toBe(false) }, { timeout: 3_000, interval: 100 })
    context.state = 'interrupted' as AudioContextState
    context.resume.mockClear()
    document.dispatchEvent(new Event('visibilitychange'))
    expect(viewer.audioBlocked.value).toBe(true)
    expect(context.resume).toHaveBeenCalled()
  })

  it('gets sound back by itself after something took it, without another tap', async () => {
    vi.useFakeTimers()
    try {
      const { viewer, context } = await listen()
      await vi.advanceTimersByTimeAsync(1_000)
      context.state = 'interrupted' as AudioContextState
      context.onstatechange?.()
      expect(viewer.audioBlocked.value).toBe(true)
      expect(viewer.soundHold.value).toEqual({ taken: true, again: false, tap: false })
      FakeContext.startState = 'suspended'
      await vi.advanceTimersByTimeAsync(7_000)
      expect(viewer.soundHold.value).toEqual({ taken: true, again: false, tap: true })
      expect(context.resume.mock.calls.length).toBeLessThan(6)
      FakeContext.startState = 'running'
      await vi.advanceTimersByTimeAsync(17_000)
      expect(context.state).toBe('running')
      expect(viewer.audioBlocked.value).toBe(false)
      expect(viewer.soundHold.value).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('leaves the sound alone while nobody sees the page, and asks for it on the return', async () => {
    vi.useFakeTimers()
    const visible = vi.spyOn(document, 'visibilityState', 'get')
    try {
      const { viewer, context } = await listen()
      await vi.advanceTimersByTimeAsync(1_000)
      visible.mockReturnValue('hidden')
      context.state = 'interrupted' as AudioContextState
      context.onstatechange?.()
      context.resume.mockClear()
      await vi.advanceTimersByTimeAsync(60_000)
      expect(context.resume).not.toHaveBeenCalled()
      visible.mockReturnValue('visible')
      document.dispatchEvent(new Event('visibilitychange'))
      await vi.advanceTimersByTimeAsync(2_000)
      expect(viewer.audioBlocked.value).toBe(false)
    } finally {
      visible.mockRestore()
      vi.useRealTimers()
    }
  })

  it('plays the element again by itself where nothing else plays', async () => {
    vi.useFakeTimers()
    try {
      vi.stubGlobal('AudioContext', undefined)
      const { viewer, audio } = await listen()
      let paused = false
      Object.defineProperty(audio, 'paused', { get: () => paused })
      const look = async (times: number) => { for (let i = 0; i < times; i++) { await viewer.soundReceived(); await vi.advanceTimersByTimeAsync(1_000) } }
      await look(2)
      audio.play = vi.fn(async () => { paused = false })
      paused = true
      audio.dispatchEvent(new Event('pause'))
      expect(viewer.audioBlocked.value).toBe(true)
      await look(4)
      expect(audio.play).toHaveBeenCalled()
      expect(viewer.audioBlocked.value).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('takes the constant that zeros from the iPad decode to on LiveKit for a dead microphone, and a very quiet room for a live one', async () => {
    const { viewer } = await listen()
    for (const [steps, silent] of [[0, true], [1, true], [2, false]] as const) {
      FakeContext.loudness = steps / 32767
      const evidence = createSoundEvidence()
      for (let at = 0; at <= MICROPHONE_WINDOW_MS + 1_000; at += 1_000) evidence.record({ bytes: at + 1, peak: (await viewer.soundReceived())!.peak }, at)
      expect(evidence.microphone(MICROPHONE_WINDOW_MS + 1_000)).toBe(silent ? 'dead' : 'live')
    }
  })

  it('does not believe a context that says it runs while its clock stands still', async () => {
    vi.useFakeTimers()
    try {
      const { viewer, context } = await listen()
      for (const clock of [1, 2]) {
        context.currentTime = clock
        await viewer.soundReceived()
        await vi.advanceTimersByTimeAsync(1_000)
        expect(viewer.audioBlocked.value).toBe(false)
      }
      await vi.advanceTimersByTimeAsync(1_000)
      await viewer.soundReceived()
      expect(viewer.audioBlocked.value).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('tears the graph down when the track goes away', async () => {
    const { context, track } = await listen()
    liveKit.FakeRoom.last!.emit('trackUnsubscribed', track)
    expect(context.gains.slice(0, 2).every(node => node.disconnected)).toBe(true)
    expect(context.sources[0].disconnected).toBe(true)
  })

  it('builds the graph when the element arrives after the track', async () => {
    const { viewer } = mountViewer()
    await viewer.connect()
    liveKit.FakeRoom.last!.emit('trackSubscribed', audioTrack(), publication('audio'))
    expect(FakeContext.created).toHaveLength(0)
    const audio = element()
    viewer.setAudioElement(audio)
    expect(FakeContext.created).toHaveLength(1)
    expect(audio.muted).toBe(true)
    // Vue re-runs the ref callback (null, then the element): the graph goes
    // silent with the element and comes back with it, on the same context.
    viewer.setAudioElement(null)
    expect(FakeContext.created[0].sources[0].disconnected).toBe(true)
    expect(FakeContext.created[0].gains.slice(0, 2).every(node => node.disconnected)).toBe(true)
    viewer.setAudioElement(audio)
    expect(FakeContext.created).toHaveLength(1)
    expect(FakeContext.created[0].sources).toHaveLength(2)
    expect(FakeContext.created[0].sources[1].disconnected).toBe(false)
    expect(audio.muted).toBe(true)
  })

  it('keeps the element silent when LiveKit unmutes it (Listen, or iOS returning to the page)', async () => {
    const { viewer, audio, context } = await listen()
    // What room.startAudio() does to every attached element.
    audio.muted = false
    audio.volume = 1
    audio.dispatchEvent(new Event('volumechange'))
    expect(audio.muted).toBe(true)
    expect(audio.volume).toBe(0)

    viewer.setMuted(true)
    await viewer.enableAudio()
    expect(audio.muted).toBe(true)
    expect(muteGain(context)).toBe(0)
  })

  it('is silent while the parent talks to the room, without calling that muted, and as they chose after it', async () => {
    const { viewer, context } = await listen()
    viewer.hush(true)
    expect(muteGain(context)).toBe(0)
    expect(viewer.muted.value).toBe(false)
    viewer.hush(false)
    expect(muteGain(context)).toBe(1)
    viewer.setMuted(true)
    viewer.hush(true)
    viewer.hush(false)
    expect(muteGain(context)).toBe(0)
  })

  it('stays silent when the sound comes anew while the parent talks', async () => {
    const { viewer, context } = await listen()
    viewer.hush(true)
    const before = context.gains.length
    liveKit.FakeRoom.last!.emit('trackSubscribed', audioTrack(), publication('audio'))
    const [, mute] = context.gains.slice(before)
    expect(mute!.gain.value).toBe(0)
    viewer.hush(false)
    expect(mute!.gain.value).toBe(1)
  })

  describe('what the iPad says of a parent who talks', () => {
    const iPad = (talk: string, role = 'monitor') => ({ identity: role, metadata: JSON.stringify({ role }), attributes: { talk }, trackPublications: new Map() })
    const there = async (...devices: ReturnType<typeof iPad>[]) => {
      const made = await listen()
      const live = liveKit.FakeRoom.last!
      Object.assign(live, { state: 'connected' })
      live.remoteParticipants = new Map(devices.map(device => [device.identity, device]))
      return { ...made, live }
    }

    it('takes what arrives meanwhile for nothing, and says who talks', async () => {
      const device = iPad('ready')
      const { viewer } = await there(device)
      const sample = async () => ({ ...await viewer.soundReceived(), talks: viewer.talks.value })
      expect(await sample()).toMatchObject({ talks: null })
      expect(await sample()).not.toHaveProperty('covered')
      device.attributes.talk = 'busy'
      expect(await sample()).toMatchObject({ covered: 'unknown', peak: null, talks: 'someone' })
      device.attributes.talk = 'busy-alive'
      expect(await sample()).toMatchObject({ covered: 'alive', talks: 'someone' })
      viewer.hush(true)
      expect(await sample()).toMatchObject({ covered: 'alive', talks: 'you' })
      viewer.hush(false)
      // For the moment in which the iPad gives its microphone back.
      expect(await sample()).toMatchObject({ covered: 'alive', talks: 'you' })
      device.attributes.talk = 'pause'
      expect(await sample()).toMatchObject({ talks: null })
    })

    it('stops trusting that its microphone works once it has not said so for 15 seconds', async () => {
      const device = iPad('ready')
      const { viewer } = await there(device)
      let now = performance.now()
      const clock = vi.spyOn(performance, 'now').mockImplementation(() => now)
      onTestFinished(() => clock.mockRestore())
      const says = (attributes: object) => Object.assign(device.attributes, attributes)
      const at = (seconds: number) => { now += seconds * 1_000; return viewer.talkLine()!.iPad() }
      says({ talk: 'busy-alive', talkBeat: '1' })
      expect(at(0)).toBe('busy-alive')
      expect(at(14)).toBe('busy-alive')
      says({ talkBeat: '2' })
      expect(at(14)).toBe('busy-alive')
      expect(at(14)).toBe('busy-alive')
      expect(at(2)).toBe('busy')
      expect(await viewer.soundReceived()).toMatchObject({ covered: 'unknown' })
      // Heard from again.
      says({ talkBeat: '3' })
      expect(at(1)).toBe('busy-alive')
      // The rest holds for as long as it stands there.
      says({ talk: 'ready' })
      expect(at(60)).toBe('ready')
      says({ talk: 'busy-alive', talkBeat: '3' })
      expect(at(1)).toBe('busy-alive')
      expect(at(15)).toBe('busy')
    })

    it('believes nobody but the iPad', async () => {
      const { viewer, live } = await there(iPad('busy', 'viewer'))
      expect(viewer.talkLine()!.iPad()).toBeNull()
      expect(viewer.talkLine()!.nursery!()).toBeNull()
      const heard = vi.fn()
      viewer.talkLine()!.listen(heard)
      const message = { type: 'talk-heard', id: 'x', heard: true } as const
      for (const from of [iPad('', 'viewer'), iPad('', 'owner'), undefined]) live.emit('data', encodeTalk(message), from, 0, TALK_TOPIC)
      expect(heard).not.toHaveBeenCalled()
      live.emit('data', encodeTalk(message), iPad('ready'), 0, TALK_TOPIC)
      expect(heard).toHaveBeenCalledWith(message)
    })
  })

  it('never takes a parent who talks to the room for the room', async () => {
    const { context } = await listen()
    const setSubscribed = vi.fn()
    const before = context.sources.length
    liveKit.FakeRoom.last!.emit('trackSubscribed', { kind: 'audio', attach: vi.fn(), detach: vi.fn(() => []), mediaStreamTrack: {} }, { setSubscribed }, { identity: '7837fa47-f652-44dd-8347-9b94a192692b:talk' })
    expect(setSubscribed).toHaveBeenCalledWith(false)
    expect(context.sources).toHaveLength(before)
  })

  it('resumes the context first on Listen, while the tap still counts as a gesture', async () => {
    FakeContext.startState = 'suspended'
    const { viewer, context, audio } = await listen()
    context.resume.mockClear()
    const play = vi.mocked(audio.play)
    play.mockClear()
    const done = viewer.enableAudio()
    // Both before anything is waited for.
    expect(context.resume).toHaveBeenCalled()
    expect(play).toHaveBeenCalled()
    await done
    // On an iPhone it would add a silent element, and stop that whenever the page is left.
    expect(liveKit.FakeRoom.last!.startAudio).not.toHaveBeenCalled()
  })

  it('does not throw from Listen when resuming the context fails', async () => {
    const { viewer, context } = await listen()
    context.resume.mockRejectedValueOnce(new Error('not allowed'))
    await expect(viewer.enableAudio()).resolves.toBeUndefined()
  })

  it('falls back to the element at volume 1 where Web Audio is missing', async () => {
    vi.stubGlobal('AudioContext', undefined)
    const { viewer, audio } = await listen({ nursery: maya })
    expect(audio.muted).toBe(false)
    expect(audio.volume).toBe(1)
    viewer.setMuted(true)
    expect(audio.muted).toBe(true)
    setRoomBoost('maya', 'max')
    expect(audio.volume).toBe(1)
  })

  it('hushes the element too while the parent talks', async () => {
    vi.stubGlobal('AudioContext', undefined)
    const { viewer, audio } = await listen()
    viewer.hush(true)
    audio.muted = false
    audio.dispatchEvent(new Event('volumechange'))
    expect(audio.muted).toBe(true)
    viewer.hush(false)
    expect(audio.muted).toBe(false)
  })

  it('keeps Mute on the element fallback when LiveKit unmutes it on returning to the page', async () => {
    vi.stubGlobal('AudioContext', undefined)
    const { viewer, audio } = await listen()
    viewer.setMuted(true)
    audio.muted = false
    audio.dispatchEvent(new Event('volumechange'))
    expect(audio.muted).toBe(true)
    viewer.setMuted(false)
    expect(audio.muted).toBe(false)
  })

  it('shows Listen while the element is paused where nothing else plays, but not next to the graph', async () => {
    const graph = await listen()
    graph.audio.dispatchEvent(new Event('pause'))
    expect(graph.viewer.audioBlocked.value).toBe(false)
    vi.stubGlobal('AudioContext', undefined)
    graph.wrapper.unmount()
    const { viewer, audio } = await listen()
    audio.dispatchEvent(new Event('pause'))
    expect(viewer.audioBlocked.value).toBe(true)
    audio.dispatchEvent(new Event('playing'))
    expect(viewer.audioBlocked.value).toBe(false)
  })

  it('readies sound within the tap that chooses a room, and keeps it when another view closes', async () => {
    const other = await listen()
    const { viewer } = mountViewer()
    other.context.resume.mockClear()
    const switching = viewer.switchNursery({ id: 'leo', displayName: 'Leo' })
    expect(other.context.resume).toHaveBeenCalled()
    other.wrapper.unmount()
    expect(other.context.close).not.toHaveBeenCalled()
    await switching.catch(() => undefined)
  })

  it('falls back to the element if building the graph throws, leaving no nodes behind', async () => {
    vi.stubGlobal('AudioContext', class extends FakeContext {
      override createDynamicsCompressor(): never { throw new Error('no') }
    })
    const { audio, context } = await listen()
    expect(audio.muted).toBe(false)
    expect(audio.volume).toBe(1)
    expect(context.sources[0].disconnected).toBe(true)
    expect(context.gains.slice(0, 2).every(node => node.disconnected)).toBe(true)
    expect(context.onstatechange).toBeNull()
  })

  it('keeps the element on iOS Safari without the Audio Session API (Web Audio would obey the silent switch)', async () => {
    const ua = vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X)')
    onTestFinished(() => ua.mockRestore())
    const { audio } = await listen()
    expect(FakeContext.created).toHaveLength(0)
    expect(audio.muted).toBe(false)
    expect(audio.volume).toBe(1)
  })

  it("asks for a 'playback' audio session where Safari has one, and gives it back on leaving the page", async () => {
    const session = { type: 'auto' }
    const ua = vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)')
    onTestFinished(() => ua.mockRestore())
    Object.defineProperty(navigator, 'audioSession', { value: session, configurable: true })
    onTestFinished(() => { delete (navigator as { audioSession?: unknown }).audioSession })
    const { wrapper } = await listen()
    expect(FakeContext.created).toHaveLength(1)
    expect(session.type).toBe('playback')
    wrapper.unmount()
    expect(session.type).toBe('auto')
  })
})

describe('parent viewer on native iOS: listening boost', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    forgetRefusedDevicesForTests()
    localStorage.clear()
    credential.value = { ...original }
    platform.name = 'ios'
  })

  const gains = () => (plugin.setBoost.mock.calls as unknown as [{ gain: number; nurseryId?: string }][]).map(([{ gain, nurseryId }]) => [nurseryId, Math.round(gain * 100) / 100])

  it('sends the device\'s and the room\'s volume before native audio starts, and every change after', async () => {
    localStorage.setItem(ROOM_BOOSTS_STORAGE_KEY, JSON.stringify({ maya: 'normal' }))
    const { viewer } = mountViewer({ nursery: { id: 'maya', displayName: 'Maya' } })
    await viewer.connect()
    await vi.waitFor(() => expect(plugin.start).toHaveBeenCalled())
    // The room's own comes last: an older app, which knows no rooms, goes by that.
    expect(gains()).toEqual([[undefined, 5.62], ['maya', 1]])
    expect(plugin.setBoost.mock.invocationCallOrder[1]).toBeLessThan(plugin.start.mock.invocationCallOrder[0])
    plugin.setBoost.mockClear()
    setRoomBoost('maya', 'max')
    setRoomBoost('maya', 'loud')
    setRoomBoost('maya', 'normal')
    expect(gains()).toEqual([['maya', 10], ['maya', 3.16], ['maya', 1]])
    // Nothing is started or stopped for it.
    expect(plugin.start).toHaveBeenCalledTimes(1)
    expect(plugin.stop).not.toHaveBeenCalled()
    expect(plugin.setMuted).not.toHaveBeenCalled()
  })

  it('goes by the device\'s until it knows which room it is, then by the room\'s', async () => {
    localStorage.setItem(ROOM_BOOSTS_STORAGE_KEY, JSON.stringify({ maya: 'max' }))
    api.getMediaToken.mockResolvedValueOnce({ token: 'jwt', wsUrl: 'wss://test', roomName: 'room', role: 'owner', purpose: 'video', nursery: { id: 'maya', displayName: 'Maya' } } as never)
    const { viewer } = mountViewer()
    await viewer.connect()
    await vi.waitFor(() => expect(plugin.start).toHaveBeenCalled())
    expect(gains()[0]).toEqual([undefined, 5.62])
    expect(gains().at(-1)).toEqual(['maya', 10])
  })

  it('still starts audio if the boost call fails', async () => {
    plugin.setBoost.mockRejectedValueOnce(new Error('nope'))
    const { viewer } = mountViewer()
    await viewer.connect()
    await vi.waitFor(() => expect(plugin.start).toHaveBeenCalled())
  })
})

describe('switching nurseries', () => {
  const maya = { id: 'maya', displayName: 'Maya' }
  const leo = { id: 'leo', displayName: 'Leo' }
  const tokenFor = (nursery: { id: string; displayName: string }) =>
    ({ token: `jwt-${nursery.id}`, wsUrl: 'wss://test', roomName: nursery.id, role: 'owner', purpose: 'video', nursery, nurseryCount: 2 })
  const track = (kind: 'audio' | 'video') => ({ kind, mediaStreamTrack: {}, attach: vi.fn(), detach: vi.fn() })
  const serve = () => api.getMediaToken.mockImplementation((async (_credential: unknown, _purpose: string, nurseryId?: string) =>
    tokenFor(nurseryId === 'leo' ? leo : maya)) as never)

  beforeEach(() => {
    vi.clearAllMocks()
    forgetRefusedDevicesForTests()
    localStorage.clear()
    credential.value = { ...original }
    platform.name = 'web'
    serve()
  })
  afterEach(() => {
    api.getMediaToken.mockImplementation(async () => ({ token: 'jwt', wsUrl: 'wss://test', roomName: 'room', role: 'owner', purpose: 'video' }))
  })

  it('opens the home nursery by default and names the room the server opened', async () => {
    const { viewer } = mountViewer()
    await viewer.connect()
    expect(api.getMediaToken).toHaveBeenCalledWith(credential.value, 'video')
    expect(viewer.nurseryId.value).toBe('maya')
    expect(viewer.nurseryName.value).toBe('Maya')
    expect(viewer.severalNurseries.value).toBe(true)
  })

  it('drops the old room\'s picture and sound at once, before the new room answers', async () => {
    const { viewer } = mountViewer()
    await viewer.connect()
    const oldRoom = liveKit.FakeRoom.last!
    const picture = track('video')
    const sound = track('audio')
    viewer.setAudioElement(document.createElement('audio'))
    oldRoom.emit('trackSubscribed', picture, publication('video'))
    oldRoom.emit('trackSubscribed', sound, publication('audio'))
    expect(viewer.videoAvailable.value).toBe(true)

    api.getMediaToken.mockImplementationOnce(() => new Promise(() => undefined))
    void viewer.switchNursery(leo)
    expect(oldRoom.disconnect).toHaveBeenCalled()
    expect(picture.detach).toHaveBeenCalled()
    expect(sound.detach).toHaveBeenCalled()
    expect(viewer.videoAvailable.value).toBe(false)
    expect(viewer.nurseryName.value).toBe('Leo')
    await vi.waitFor(() => expect(viewer.state.value).toBe('connecting'))
  })

  it('ignores everything the old room still sends after the switch', async () => {
    const { viewer } = mountViewer()
    viewer.setAudioElement(document.createElement('audio'))
    await viewer.connect()
    const oldRoom = liveKit.FakeRoom.last!
    await viewer.switchNursery(leo)
    const late = track('audio')
    oldRoom.emit('trackSubscribed', late, publication('audio'))
    oldRoom.emit('trackSubscribed', track('video'), publication('video'))
    oldRoom.emit('reconnecting')
    oldRoom.emit('disconnected', 99)
    expect(late.attach).not.toHaveBeenCalled()
    expect(viewer.videoAvailable.value).toBe(false)
    expect(viewer.state.value).toBe('connected')
    expect(viewer.nurseryName.value).toBe('Leo')
  })

  it('ends in the last room tapped, whatever order the servers answer in', async () => {
    const { viewer } = mountViewer()
    await viewer.connect()
    let answerLeo!: () => void
    api.getMediaToken.mockImplementationOnce((() => new Promise(resolve => { answerLeo = () => resolve(tokenFor(leo)) })) as never)
    const first = viewer.switchNursery(leo)
    await new Promise(resolve => setTimeout(resolve, 0))
    await viewer.switchNursery(maya)
    const winner = liveKit.FakeRoom.last
    answerLeo()
    await first
    expect(liveKit.FakeRoom.last).toBe(winner)
    expect(viewer.nurseryName.value).toBe('Maya')
    expect(viewer.state.value).toBe('connected')
  })

  it('keeps trying the chosen room after a failure and never falls back to the old one', async () => {
    vi.useFakeTimers()
    try {
      const { viewer } = mountViewer()
      await viewer.connect()
      api.getMediaToken.mockRejectedValueOnce(new Error('network down'))
      await viewer.switchNursery(leo)
      expect(viewer.state.value).toBe('reconnecting')
      expect(viewer.nurseryName.value).toBe('Leo')
      await vi.advanceTimersByTimeAsync(1_500)
      expect(api.getMediaToken).toHaveBeenLastCalledWith(credential.value, 'video', 'leo')
      expect(viewer.state.value).toBe('connected')
    } finally {
      vi.useRealTimers()
    }
  })

  it('refuses a token for another room than the one chosen', async () => {
    const { viewer } = mountViewer()
    await viewer.connect()
    const before = liveKit.FakeRoom.last
    api.getMediaToken.mockResolvedValueOnce(tokenFor(maya) as never)
    await viewer.switchNursery(leo)
    expect(liveKit.FakeRoom.last).toBe(before)
    expect(viewer.state.value).toBe('reconnecting')
    viewer.disconnect()
  })

  it('says so when the room is no longer available, without retrying or removing the device', async () => {
    platform.name = 'ios'
    const { viewer } = mountViewer()
    await viewer.connect()
    api.getMediaToken.mockRejectedValueOnce(new MonitorApiError(404, NURSERY_NOT_FOUND))
    await viewer.switchNursery(leo)
    expect(viewer.nurseryUnavailable.value).toBe(true)
    expect(viewer.state.value).toBe('error')
    expect(viewer.error.value).toBe('Leo is no longer available to this phone. Choose another room.')
    // Native keeps trying, so its alarm still covers a locked phone.
    expect(plugin.stop).not.toHaveBeenCalled()
    await viewer.switchNursery(maya)
    expect(viewer.state.value).toBe('connected')
    expect(viewer.nurseryUnavailable.value).toBe(false)
  })

  it('unmutes on a switch, so a muted room can\'t make the next one seem quiet', async () => {
    const { viewer } = mountViewer()
    await viewer.connect()
    viewer.setMuted(true)
    await viewer.switchNursery(leo)
    expect(viewer.muted.value).toBe(false)
  })

  it('moves native audio with the picture, unmuting only in the new room', async () => {
    platform.name = 'ios'
    const { viewer } = mountViewer()
    await viewer.connect()
    await vi.waitFor(() => expect(plugin.start).toHaveBeenCalledTimes(1))
    viewer.setMuted(true)
    plugin.setMuted.mockClear()
    await viewer.switchNursery(leo)
    await vi.waitFor(() => expect(plugin.start).toHaveBeenCalledTimes(2))
    expect(plugin.start).toHaveBeenLastCalledWith({
      apiBase: 'https://riselight.test', deviceId: original.deviceId, secret: original.secret,
      nurseryId: 'leo', nurseryName: 'Leo', muted: false
    })
    expect(plugin.setMuted).not.toHaveBeenCalled()
    // Never stopped in between: with the phone about to lock, iOS could suspend the app.
    expect(plugin.stop).not.toHaveBeenCalled()
  })

  it('silences native audio if the new room\'s start fails, rather than leave the old room playing', async () => {
    platform.name = 'ios'
    const { viewer } = mountViewer()
    await viewer.connect()
    await vi.waitFor(() => expect(plugin.start).toHaveBeenCalledTimes(1))
    plugin.start.mockRejectedValueOnce(new Error('bridge failed'))
    await viewer.switchNursery(leo)
    await vi.waitFor(() => expect(plugin.stop).toHaveBeenCalled())
    expect(viewer.nativeAudioStopped.value).toBe(true)
  })

  it('reopens the last chosen room, but not one chosen under an earlier pairing', async () => {
    const first = mountViewer()
    await first.viewer.connect()
    await first.viewer.switchNursery(leo)
    first.wrapper.unmount()

    const again = mountViewer()
    await again.viewer.connect()
    expect(api.getMediaToken).toHaveBeenLastCalledWith(credential.value, 'video', 'leo')
    again.wrapper.unmount()

    credential.value = { ...original, deviceId: 'another-device' }
    await mountViewer().viewer.connect()
    expect(api.getMediaToken).toHaveBeenLastCalledWith(credential.value, 'video')
  })

  it('does nothing when the room already playing is tapped', async () => {
    const { viewer } = mountViewer()
    await viewer.connect()
    const room = liveKit.FakeRoom.last!
    await viewer.switchNursery(maya)
    expect(room.disconnect).not.toHaveBeenCalled()
  })

  it('tells native that the room already playing was chosen, so it alarms if never heard, now and after reopening', async () => {
    platform.name = 'ios'
    const { viewer, wrapper } = mountViewer()
    await viewer.connect()
    await vi.waitFor(() => expect(plugin.start).toHaveBeenCalledTimes(1))
    expect(plugin.start).toHaveBeenLastCalledWith(expect.objectContaining({ nurseryId: undefined }))
    const room = liveKit.FakeRoom.last!
    await viewer.switchNursery(maya)
    await vi.waitFor(() => expect(plugin.start).toHaveBeenCalledTimes(2))
    expect(plugin.start).toHaveBeenLastCalledWith(expect.objectContaining({ nurseryId: 'maya', muted: undefined }))
    expect(room.disconnect).not.toHaveBeenCalled()
    wrapper.unmount()

    await mountViewer().viewer.connect()
    await vi.waitFor(() => expect(plugin.start).toHaveBeenCalledTimes(3))
    expect(plugin.start).toHaveBeenLastCalledWith(expect.objectContaining({ nurseryId: 'maya' }))
  })
  describe('when the room is removed from the family', () => {
    const removed = (name = 'Leo') => new MonitorApiError(410, 'This nursery was removed', 'nursery_removed', name)
    const list = (...nurseries: unknown[]) => ({ familyName: '', homeNurseryId: 'maya', canManage: true, nurseries })
    const native = (extra = {}) => ({ state: 'stopped', muted: false, nurseryPresent: false, alerting: false, accessRemoved: false, nurseryRemoved: true, ...extra })
    beforeEach(() => {
      useNurseries().forget()
      api.getNurseries.mockResolvedValue(list(maya))
    })
    // The list is asked for on every connection, so by default it has both rooms.
    const watching = async (rooms = list(maya, leo)) => {
      api.getNurseries.mockResolvedValue(rooms)
      const mounted = mountViewer()
      await mounted.viewer.connect()
      await mounted.viewer.switchNursery(leo)
      expect(mounted.viewer.nurseryName.value).toBe('Leo')
      return mounted
    }

    it('says so, shows nothing, retries nothing and opens no other room', async () => {
      vi.useFakeTimers()
      try {
        const { viewer, wrapper } = await watching()
        const room = liveKit.FakeRoom.last!
        const picture = track('video')
        room.emit('trackSubscribed', picture, publication('video'))
        api.getMediaToken.mockRejectedValue(removed())
        room.emit('disconnected', 5)
        await vi.advanceTimersByTimeAsync(1_500)
        expect(viewer.state.value).toBe('error')
        expect(viewer.nurseryRemoved.value).toBe(true)
        expect(viewer.videoAvailable.value).toBe(false)
        expect(viewer.nurseryId.value).toBeNull()
        expect(viewer.error.value).toBe('Leo was removed, so this phone is not monitoring it. Choose another room.')
        api.getMediaToken.mockClear()
        await vi.advanceTimersByTimeAsync(120_000)
        expect(api.getMediaToken).not.toHaveBeenCalled()
        wrapper.unmount()
      } finally {
        vi.useRealTimers()
      }
    })

    it('says the phone lost access once it has, not that a room was removed before', async () => {
      const { viewer } = await watching()
      api.getMediaToken.mockRejectedValueOnce(removed())
      await viewer.connect()
      expect(viewer.nurseryRemoved.value).toBe(true)
      viewer.disconnect()
      // Another view of the same phone (two rooms at once) hears of it first.
      const other = mountViewer().viewer
      await refuse(other, () => other.switchNursery(maya))
      await viewer.connect()
      expect(viewer.error.value).toBe(viewer.accessRemovedMessage)
      expect(viewer.nurseryRemoved.value).toBe(false)
    })

    it('says so too where a room is chosen before anything was opened', async () => {
      const first = await watching()
      await refuse(first.viewer, () => first.viewer.connect())
      first.wrapper.unmount()
      const { viewer } = mountViewer()
      expect(viewer.state.value).toBe('disabled')
      await viewer.switchNursery(maya)
      expect(viewer.error.value).toBe(viewer.accessRemovedMessage)
    })

    it('still says so when opened again, rather than show the home room, until one is picked', async () => {
      const first = await watching()
      api.getMediaToken.mockRejectedValueOnce(removed())
      await first.viewer.connect()
      first.wrapper.unmount()
      expect(localStorage.getItem('riselight-monitor-nursery-v1')).not.toContain('"id"')

      api.getMediaToken.mockClear()
      const again = mountViewer()
      await again.viewer.connect()
      expect(api.getMediaToken).not.toHaveBeenCalled()
      expect(again.viewer.error.value).toContain('Leo was removed')
      await again.viewer.switchNursery(maya)
      expect(again.viewer.state.value).toBe('connected')
      expect(again.viewer.nurseryRemoved.value).toBe(false)
      expect(again.viewer.error.value).toBeNull()
      again.wrapper.unmount()

      await mountViewer().viewer.connect()
      expect(api.getMediaToken).toHaveBeenLastCalledWith(credential.value, 'video', 'maya')
    })

    it('tells someone with no other room what to do', async () => {
      api.getNurseries.mockResolvedValue(list())
      api.getMediaToken.mockRejectedValueOnce(removed())
      const { viewer } = mountViewer()
      await viewer.connect()
      await vi.waitFor(() => expect(viewer.error.value).toContain('You have no nursery to watch. Ask the family for a new invitation.'))
    })

    it('asks again when the family list no longer has the room, in case its connection never closed', async () => {
      const { viewer } = await watching()
      const room = liveKit.FakeRoom.last!
      api.getNurseries.mockResolvedValue(list(maya, leo))
      await useNurseries().refreshNow(credential.value as never)
      expect(room.disconnect).not.toHaveBeenCalled()
      api.getMediaToken.mockRejectedValue(removed())
      api.getNurseries.mockResolvedValue(list(maya))
      await useNurseries().refreshNow(credential.value as never)
      await vi.waitFor(() => expect(viewer.nurseryRemoved.value).toBe(true))
      expect(room.disconnect).toHaveBeenCalled()
    })

    it('looks at the list again once connected: the room may have been removed while joining it', { timeout: 15_000 }, async () => {
      // Read before the removal, or just after it while still connecting: neither ends the connection.
      api.getNurseries.mockImplementation(async () => list(maya))
      const mounted = mountViewer()
      await mounted.viewer.connect()
      await vi.waitFor(() => expect(useNurseries().list.value?.nurseries).toHaveLength(1))
      let join!: () => void
      api.getMediaToken.mockImplementationOnce((() => new Promise(resolve => { join = () => resolve(tokenFor(leo)) })) as never)
      const switching = mounted.viewer.switchNursery(leo)
      await vi.waitFor(() => expect(mounted.viewer.state.value).toBe('connecting'))
      await useNurseries().refreshNow(credential.value as never)
      expect(mounted.viewer.nurseryRemoved.value).toBe(false)
      api.getMediaToken.mockRejectedValue(removed())
      join()
      await switching
      // The gate may hold it back for 5 seconds.
      await vi.waitFor(() => expect(mounted.viewer.nurseryRemoved.value).toBe(true), 7_000)
      expect(mounted.viewer.error.value).toContain('Leo was removed')
    })

    it('looks again after the connection comes back by itself', { timeout: 15_000 }, async () => {
      const { viewer } = await watching(list(maya, leo))
      api.getMediaToken.mockRejectedValue(removed())
      api.getNurseries.mockResolvedValue(list(maya))
      liveKit.FakeRoom.last!.emit('reconnecting')
      liveKit.FakeRoom.last!.emit('reconnected')
      await vi.waitFor(() => expect(viewer.nurseryRemoved.value).toBe(true), 7_000)
    })

    it('never has native open the home nursery when the chosen room is removed as it starts', async () => {
      platform.name = 'ios'
      const { viewer } = await watching()
      await vi.waitFor(() => expect(plugin.start).toHaveBeenCalledTimes(2))
      let settle!: () => void
      plugin.setBackgroundAudio.mockImplementationOnce(() => new Promise(resolve => { settle = () => resolve(undefined) }))
      api.getMediaToken.mockRejectedValueOnce(removed('Guest'))
      await viewer.switchNursery({ id: 'guest', displayName: 'Guest' })
      expect(viewer.nurseryRemoved.value).toBe(true)
      settle()
      await vi.waitFor(() => expect(plugin.start).toHaveBeenCalledTimes(3))
      expect(plugin.start).toHaveBeenLastCalledWith(expect.objectContaining({ nurseryId: 'guest' }))
    })

    it('has native look for itself, never just stops it: a locked phone needs its notification', async () => {
      platform.name = 'ios'
      const { viewer } = await watching()
      await vi.waitFor(() => expect(plugin.start).toHaveBeenCalledTimes(2))
      api.getMediaToken.mockRejectedValueOnce(removed())
      await viewer.connect()
      expect(plugin.recheck).toHaveBeenCalledTimes(1)
      expect(plugin.stop).not.toHaveBeenCalled()
      await viewer.enableAudio()
      expect(plugin.start).toHaveBeenCalledTimes(2)
      await viewer.switchNursery(maya)
      await vi.waitFor(() => expect(plugin.start).toHaveBeenCalledTimes(3))
    })

    it('stops the picture when native hears of it first, but not for a room already left', async () => {
      platform.name = 'ios'
      const { viewer } = await watching()
      await vi.waitFor(() => expect(plugin.start).toHaveBeenCalledTimes(2))
      const room = liveKit.FakeRoom.last!
      plugin.emit(native({ nurseryId: 'maya' }))
      expect(viewer.state.value).toBe('connected')
      plugin.emit(native({ nurseryId: 'leo', nurseryName: 'Leo' }))
      expect(viewer.state.value).toBe('error')
      expect(viewer.error.value).toContain('Leo was removed')
      expect(room.disconnect).toHaveBeenCalled()
    })
  })
})
