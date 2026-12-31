// @vitest-environment happy-dom
import { enableAutoUnmount, mount } from '@vue/test-utils'
import { defineComponent, ref } from 'vue'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { FakeContext } from './helpers/fakeSound'

// What useMonitorPublisher does with its own microphone while a parent talks through LiveKit.

const liveKit = vi.hoisted(() => {
  class FakeRoom {
    static last: FakeRoom
    state = 'disconnected'
    handlers = new Map<string, ((...args: unknown[]) => void)[]>()
    remoteParticipants = new Map<string, object>()
    trackPublications = new Map<object, { track: object }>()
    localParticipant = {
      trackPublications: this.trackPublications,
      publishTrack: vi.fn(async (one: object) => { this.trackPublications.set(one, { track: one }) }),
      unpublishTrack: vi.fn(async (one: object) => { this.trackPublications.delete(one) }),
      publishData: vi.fn(async () => undefined), setAttributes: vi.fn(async (_attributes: object) => undefined)
    }
    connect = vi.fn(async (_url: string, _token: string, _options: object) => { this.state = 'connected' })
    disconnect = vi.fn(() => { this.state = 'disconnected'; this.emit('disconnected', 1) })
    constructor() { FakeRoom.last = this }
    on(event: string, handler: (...args: unknown[]) => void) { this.handlers.set(event, [...this.handlers.get(event) ?? [], handler]); return this }
    emit(event: string, ...args: unknown[]) { for (const handler of this.handlers.get(event) ?? []) handler(...args) }
  }
  const replaceTrack = vi.fn(async (_track: unknown) => undefined)
  const track = (kind: string) => ({ kind, stop: vi.fn(), mediaStreamTrack: { kind, muted: false }, attach: vi.fn(), detach: vi.fn(), on: vi.fn(), sender: { replaceTrack } })
  return {
    FakeRoom, replaceTrack,
    module: {
      Room: FakeRoom, RoomEvent: { ParticipantConnected: 'join', ParticipantDisconnected: 'leave', Disconnected: 'disconnected', TrackPublished: 'published', TrackUnpublished: 'unpublished', TrackSubscribed: 'subscribed', TrackUnsubscribed: 'unsubscribed' },
      DisconnectReason: { CLIENT_INITIATED: 1 }, Track: { Source: {} }, TrackEvent: {}, VideoPresets: { h720: { resolution: {} } },
      createLocalVideoTrack: vi.fn(async () => track('video')), createLocalAudioTrack: vi.fn(async () => track('audio'))
    }
  }
})
vi.mock('livekit-client', () => liveKit.module)
vi.mock('../utils/nativeMonitorAudio', () => ({ setNativeAudioMode: vi.fn(async () => undefined), usesNativeMonitorAudio: () => false }))
vi.mock('../utils/silentSound', () => ({ isSilent: async () => false }))
vi.mock('../composables/useMonitorCredential', () => ({
  useMonitorCredential: () => ({ credential: ref({ deviceId: 'nursery', secret: 's', role: 'monitor', monitorId: 'm', householdId: 'h' }), load: async () => undefined })
}))
vi.mock('../composables/useMonitorDevices', () => ({
  useMonitorDevices: () => ({ cameraId: ref(null), microphoneId: ref(null), refresh: async () => undefined, selectCamera: vi.fn() })
}))
const api = vi.hoisted(() => ({ getMediaToken: vi.fn() }))
vi.mock('../utils/monitorApi', async original => ({ ...await original<typeof import('../utils/monitorApi')>(), ...api }))

import { useMonitorPublisher } from '../composables/useMonitorPublisher'
import { forgetCaptureMemoryForTests } from '../utils/capturePermission'

enableAutoUnmount(afterEach)
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms)
const room = () => liveKit.FakeRoom.last
const settings = ref({ monitorEnabled: true })

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('AudioContext', FakeContext)
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('AppleWebKit/605.1.15 Chrome/143.0.0.0 Safari/604.1')
  vi.spyOn(navigator.permissions, 'query').mockResolvedValue({ state: 'granted' } as PermissionStatus)
  localStorage.clear()
  settings.value = { monitorEnabled: true }
  forgetCaptureMemoryForTests()
  liveKit.replaceTrack.mockClear()
})
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals() })

const watched = async (talk?: true) => {
  api.getMediaToken.mockResolvedValue({ token: 'jwt', wsUrl: 'wss://test', nursery: { id: 'm', displayName: 'Maya' }, ...(talk && { talk }) })
  mount(defineComponent({ setup() { useMonitorPublisher(settings as never); return () => null } }))
  await pass(1_000)
  room().remoteParticipants.set('mom:video', {})
  room().emit('join')
  await pass(1_000)
}
const talks = async () => {
  const publication = { trackSid: 'T1', kind: 'audio', setSubscribed: vi.fn() }
  room().remoteParticipants.set('mom:talk', {})
  room().emit('published', publication, { identity: 'mom:talk' })
  await pass(10)
  return publication
}
const hiss = expect.objectContaining({ hiss: true })
const microphone = expect.objectContaining({ kind: 'audio' })

it('takes nothing from a phone, and says nothing of it, where talking is off', async () => {
  await watched()
  expect((await talks()).setSubscribed).not.toHaveBeenCalled()
  expect(liveKit.replaceTrack).not.toHaveBeenCalled()
  expect(room().localParticipant.setAttributes).not.toHaveBeenCalledWith(expect.objectContaining({ talk: expect.anything() }))
})

it('sends phones a hiss while a parent talks and the same microphone afterwards, and subscribes to nothing by itself', async () => {
  await watched(true)
  expect(room().connect.mock.calls[0][2]).toEqual({ autoSubscribe: false })
  expect(room().localParticipant.setAttributes).toHaveBeenCalledWith({ talk: 'ready' })
  const publication = await talks()
  expect(liveKit.replaceTrack.mock.calls).toEqual([[hiss]])
  expect(publication.setSubscribed).toHaveBeenCalledWith(true)
  expect(room().localParticipant.setAttributes).toHaveBeenLastCalledWith({ talk: 'busy' })
  room().emit('unpublished', publication)
  await pass(1_000)
  expect(liveKit.replaceTrack.mock.calls).toEqual([[hiss], [microphone]])
  expect(room().localParticipant.setAttributes).toHaveBeenLastCalledWith({ talk: 'ready' })
  expect(liveKit.module.createLocalAudioTrack).toHaveBeenCalledTimes(liveKit.module.createLocalVideoTrack.mock.calls.length)
})

it('opens the microphone afresh rather than leave phones with the hiss', async () => {
  await watched(true)
  const publication = await talks()
  const opened = liveKit.module.createLocalAudioTrack.mock.calls.length
  liveKit.replaceTrack.mockRejectedValueOnce(new Error('no'))
  room().emit('unpublished', publication)
  await pass(1_000)
  expect(liveKit.module.createLocalAudioTrack).toHaveBeenCalledTimes(opened + 1)
})

it('ends with monitoring', async () => {
  await watched(true)
  await talks()
  settings.value = { monitorEnabled: false }
  await pass(1_000)
  expect(FakeContext.all.at(-1)!.state).toBe('closed')
  expect(FakeContext.all.at(-1)!.playing.size).toBe(0)
})
