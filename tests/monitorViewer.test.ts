// @vitest-environment happy-dom
import { mount } from '@vue/test-utils'
import { defineComponent, ref } from 'vue'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const platform = vi.hoisted(() => ({ name: 'ios' }))
const plugin = vi.hoisted(() => {
  let listener: ((status: unknown) => void) | null = null
  return {
    start: vi.fn(async () => ({ state: 'connecting', muted: false, nurseryPresent: false, alerting: false, accessRemoved: false })),
    stop: vi.fn(async () => undefined),
    setMuted: vi.fn(async () => undefined),
    setBackgroundAudio: vi.fn(async () => undefined),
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
    Disconnected: 'disconnected'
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

const api = vi.hoisted(() => ({
  getMediaToken: vi.fn(async () => ({ token: 'jwt', wsUrl: 'wss://test', roomName: 'room', role: 'owner', purpose: 'video' }))
}))
vi.mock('../utils/monitorApi', async original => ({
  ...await original<typeof import('../utils/monitorApi')>(),
  getMediaToken: api.getMediaToken,
  monitorApiBase: () => 'https://riselight.test'
}))

import { BACKGROUND_SOUND_STORAGE_KEY, forgetRefusedDevicesForTests, useMonitorViewer } from '../composables/useMonitorViewer'
import { MonitorApiError } from '../utils/monitorApi'

const mountViewer = () => {
  let viewer!: ReturnType<typeof useMonitorViewer>
  const wrapper = mount(defineComponent({ setup() { viewer = useMonitorViewer(); return () => null } }))
  return { viewer, wrapper }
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
    let refusePending!: (cause: Error) => void
    api.getMediaToken.mockImplementationOnce(() => new Promise((_, reject) => { refusePending = reject }))
    const { viewer } = mountViewer()
    const first = viewer.connect()
    await new Promise(resolve => setTimeout(resolve, 0))
    await viewer.connect()
    expect(viewer.state.value).toBe('connected')
    refusePending(new MonitorApiError(401, 'Device authorization failed'))
    await first
    expect(viewer.state.value).toBe('error')
    expect(viewer.error.value).toBe('This device no longer has access to the monitor')
    expect(plugin.stop).toHaveBeenCalled()
  })

  it('never restarts a refused device, even after leaving and reopening the monitor', async () => {
    api.getMediaToken.mockRejectedValueOnce(new MonitorApiError(401, 'Device authorization failed'))
    const { viewer, wrapper } = mountViewer()
    await viewer.connect()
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

  it('stops native audio too when the video token is refused', async () => {
    api.getMediaToken.mockRejectedValueOnce(new MonitorApiError(401, 'Device authorization failed'))
    const { viewer } = mountViewer()
    await viewer.connect()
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
  })

  it('leave from the access-removed state clears the credential and resets state', async () => {
    api.getMediaToken.mockRejectedValueOnce(new MonitorApiError(401, 'Device authorization failed'))
    const { viewer } = mountViewer()
    await viewer.connect()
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
