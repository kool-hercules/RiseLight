// @vitest-environment happy-dom
import { enableAutoUnmount, mount } from '@vue/test-utils'
import { defineComponent, ref } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FakeContext } from './helpers/fakeSound'

// What useMonitorPublisher does with its own microphone while a parent talks.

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
  /** What has been sent so far, and how much more at each look. */
  const sent = { bytes: 0, more: 40 }
  const track = (kind: string, facing?: string) => ({ kind, stop: vi.fn(), mediaStreamTrack: { kind, muted: false, getSettings: () => ({ facingMode: facing }) }, attach: vi.fn(), detach: vi.fn(), on: vi.fn(), sender: { replaceTrack }, getSenderStats: async () => ({ bytesSent: sent.bytes += sent.more }) })
  return {
    FakeRoom, replaceTrack, sent,
    module: {
      Room: FakeRoom, RoomEvent: { ParticipantConnected: 'join', ParticipantDisconnected: 'leave', Reconnecting: 'reconnecting', Reconnected: 'reconnected', Disconnected: 'disconnected', TrackPublished: 'published', TrackUnpublished: 'unpublished', TrackSubscribed: 'subscribed', TrackUnsubscribed: 'unsubscribed' },
      DisconnectReason: { CLIENT_INITIATED: 1 }, Track: { Source: {} }, TrackEvent: {}, VideoPresets: { h720: { resolution: {} } },
      createLocalVideoTrack: vi.fn(async (options?: { facingMode?: string }) => track('video', options?.facingMode)), createLocalAudioTrack: vi.fn(async () => track('audio'))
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
  useMonitorDevices: () => ({ cameras: ref([]), cameraId: ref(null), chosenCamera: ref(null), countCameras: async () => 2, microphoneId: ref(null), refresh: async () => undefined, selectCamera: vi.fn() })
}))
const api = vi.hoisted(() => ({ getMediaToken: vi.fn(), getDirectAccess: vi.fn() }))
vi.mock('../utils/monitorApi', async original => ({ ...await original<typeof import('../utils/monitorApi')>(), ...api }))

const notices = vi.hoisted(() => ({ relearn: vi.fn(), ownVoice: (): boolean => false }))
vi.mock('../composables/useRoomNotices', () => ({
  useRoomNotices: ({ ownVoice }: { ownVoice: () => boolean }) => {
    notices.ownVoice = ownVoice
    return { choice: ref('off'), report: ref('off'), lapse: () => undefined, backOnline: () => undefined, passedOn: () => undefined, here: ref({}), choose: () => undefined, look: () => undefined, again: () => undefined, relearn: notices.relearn, lookAfresh: () => undefined }
  }
}))

import { useMonitorPublisher } from '../composables/useMonitorPublisher'
import { MonitorApiError } from '../utils/monitorApi'
import { heardServerTime } from '../utils/sharedMinute'
import { TALK_LIMIT_MS, TALK_PAUSE_MS } from '../utils/talk/talkMessages'
import { forgetCaptureMemoryForTests } from '../utils/capturePermission'

enableAutoUnmount(afterEach)
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms)
const room = () => liveKit.FakeRoom.last
const settings = ref({ monitorEnabled: true })

beforeEach(() => {
  vi.useFakeTimers()
  // Just after the hourly question.
  vi.setSystemTime(new Date('2027-01-01T20:00:35Z'))
  heardServerTime(Date.now())
  vi.stubGlobal('AudioContext', FakeContext)
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('AppleWebKit/605.1.15 Chrome/143.0.0.0 Safari/604.1')
  vi.spyOn(navigator.permissions, 'query').mockResolvedValue({ state: 'granted' } as PermissionStatus)
  localStorage.clear()
  settings.value = { monitorEnabled: true }
  forgetCaptureMemoryForTests()
  liveKit.replaceTrack.mockClear()
  liveKit.sent.more = 40
  FakeContext.microphone = 1e-4
  notices.relearn.mockClear()
  api.getDirectAccess.mockReset().mockResolvedValue({ devices: [], talk: true })
})
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals() })

const joins = async (identity: string, publications: [string, object][] = []) => {
  room().remoteParticipants.set(identity, { identity, trackPublications: new Map(publications) })
  room().emit('join')
}
const watched = async (talk?: true) => {
  api.getMediaToken.mockResolvedValue({ token: 'jwt', wsUrl: 'wss://test', nursery: { id: 'm', displayName: 'Maya' }, ...(talk && { talk }) })
  let publisher!: ReturnType<typeof useMonitorPublisher>
  mount(defineComponent({ setup() { publisher = useMonitorPublisher(settings as never); return () => null } }))
  await pass(1_000)
  await joins('mom:video')
  await pass(1_000)
  return publisher
}
let sent = 0
const talks = async () => {
  const publication = { trackSid: `T${++sent}`, kind: 'audio', setSubscribed: vi.fn() }
  await joins('mom:talk', [[publication.trackSid, publication]])
  await pass(300)
  return publication
}
const hiss = expect.objectContaining({ hiss: true })
const silence = expect.objectContaining({ hiss: false })
const said = () => (room().localParticipant.setAttributes.mock.calls as [{ talk?: string }][]).flatMap(([{ talk }]) => talk === undefined ? [] : [talk])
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
  expect(room().localParticipant.setAttributes).toHaveBeenLastCalledWith({ talk: 'busy-alive', talkBeat: expect.any(String) })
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

it('opens the microphone afresh when giving it back hangs, and isn’t ready before that', async () => {
  await watched(true)
  const publication = await talks()
  const opened = liveKit.module.createLocalAudioTrack.mock.calls.length
  liveKit.replaceTrack.mockImplementationOnce(() => new Promise(() => undefined))
  const order: string[] = []
  room().localParticipant.setAttributes.mockImplementation(async attributes => { order.push((attributes as { talk: string }).talk); return undefined })
  room().localParticipant.publishTrack.mockImplementationOnce(async () => { order.push('afresh') })
  room().emit('unpublished', publication)
  await pass(2_300)
  expect(liveKit.module.createLocalAudioTrack).toHaveBeenCalledTimes(opened)
  await pass(500)
  expect(liveKit.module.createLocalAudioTrack).toHaveBeenCalledTimes(opened + 1)
  // Meanwhile it doesn't say that the microphone works either.
  expect(order).toEqual(['busy', 'afresh', 'ready'])
})

it('doesn’t take what is sent while a parent talks for its microphone, which had stopped', async () => {
  const publisher = await watched(true)
  liveKit.sent.more = 0
  await pass(30_000)
  expect(publisher.failed.value).toBe(true)
  liveKit.sent.more = 40
  const publication = await talks()
  room().emit('subscribed', { mediaStreamTrack: {}, getReceiverStats: async () => ({ bytesReceived: performance.now() }) }, publication)
  await pass(30_000)
  expect(said().at(-1)).toMatch(/^busy/)
  expect(publisher.failed.value).toBe(true)
})

it('ends with monitoring', async () => {
  await watched(true)
  await talks()
  settings.value = { monitorEnabled: false }
  await pass(1_000)
  expect(FakeContext.all.at(-1)!.state).toBe('closed')
  expect(FakeContext.all.at(-1)!.playing.size).toBe(0)
})

it('sends silence, not the hiss, while a parent talks to an iPad whose microphone gives nothing', async () => {
  await watched(true)
  FakeContext.microphone = 0
  const publication = await talks()
  await pass(500)
  expect(publication.setSubscribed).toHaveBeenCalledWith(true)
  expect(liveKit.replaceTrack.mock.calls).toEqual([[silence]])
})

it('says that somebody talks before it takes the microphone away, and that nobody does only once it is back', async () => {
  await watched(true)
  const order: string[] = []
  room().localParticipant.setAttributes.mockImplementation(async attributes => { order.push((attributes as { talk: string }).talk); return undefined })
  liveKit.replaceTrack.mockImplementation(async track => { order.push((track as { hiss?: boolean }).hiss ? 'hiss' : 'microphone'); return undefined })
  room().emit('unpublished', await talks())
  await pass(1_000)
  expect(order).toEqual(['busy', 'busy-alive', 'hiss', 'microphone', 'ready'])
  liveKit.replaceTrack.mockImplementation(async () => undefined)
})

it('lets the room be heard after the longest talk', async () => {
  await watched(true)
  const publication = await talks()
  room().emit('subscribed', { mediaStreamTrack: {}, getReceiverStats: async () => ({ bytesReceived: performance.now() }) }, publication)
  await pass(TALK_LIMIT_MS + 1_000)
  expect(said().slice(-2)).toEqual(['busy-alive', 'pause'])
  expect(liveKit.replaceTrack.mock.calls.at(-1)).toEqual([microphone])
  await pass(TALK_PAUSE_MS)
  expect(said().at(-1)).toBe('ready')
})

it('sends a phone that joins while a parent talks the same as everybody', async () => {
  await watched(true)
  // Nobody watches through LiveKit for a moment, so its microphone is opened anew.
  await talks()
  liveKit.replaceTrack.mockClear()
  const before = liveKit.module.createLocalAudioTrack.mock.calls.length
  for (const [one] of room().trackPublications) if ((one as { kind: string }).kind === 'audio') room().trackPublications.delete(one)
  const watching = room().remoteParticipants.get('mom:video')!
  const talking = room().remoteParticipants.get('mom:talk')!
  room().remoteParticipants.delete('mom:video')
  room().remoteParticipants.delete('mom:talk')
  room().emit('join')
  await pass(10)
  room().remoteParticipants.set('mom:video', watching).set('mom:talk', talking)
  room().emit('join')
  await pass(100)
  expect(liveKit.module.createLocalAudioTrack.mock.calls.length).toBe(before + 1)
  expect(liveKit.replaceTrack.mock.calls.at(-1)).toEqual([hiss])
})

it('has what listens to the room here get to know it afresh when the voice starts and ends', async () => {
  await watched(true)
  const publication = await talks()
  expect(notices.relearn).toHaveBeenCalledOnce()
  room().emit('unpublished', publication)
  await pass(1_000)
  expect(notices.relearn).toHaveBeenCalledTimes(2)
})

it('says to what listens to the room here that a parent talks, until the microphone is back with the phones', async () => {
  await watched(true)
  expect(notices.ownVoice()).toBe(false)
  const publication = await talks()
  expect(notices.ownVoice()).toBe(true)
  let back!: () => void
  liveKit.replaceTrack.mockImplementationOnce(() => new Promise(resolve => { back = () => resolve(undefined) }))
  room().emit('unpublished', publication)
  await pass(1_000)
  expect(notices.ownVoice()).toBe(true)
  back()
  await pass(10)
  expect(notices.ownVoice()).toBe(false)
})

describe('when talking is switched off', () => {
  const over = (publication: { setSubscribed: ReturnType<typeof vi.fn> }) => {
    expect(FakeContext.all.at(-1)!.state).toBe('closed')
    expect(publication.setSubscribed).toHaveBeenLastCalledWith(false)
    expect(liveKit.replaceTrack.mock.calls.at(-1)).toEqual([microphone])
  }

  it('asks within the hour though it stays connected, ends what plays, and tells phones', async () => {
    await watched(true)
    await pass(59 * 60_000 - 1_000)
    const publication = await talks()
    expect(api.getDirectAccess).not.toHaveBeenCalled()
    api.getDirectAccess.mockResolvedValue({ devices: [] })
    await pass(59_500)
    expect(api.getDirectAccess).toHaveBeenCalledOnce()
    over(publication)
    expect(said().at(-1)).toBe('')
    expect((await talks()).setSubscribed).not.toHaveBeenCalledWith(true)
    // And there is nothing to ask about any more.
    await pass(3 * 60 * 60_000)
    expect(api.getDirectAccess).toHaveBeenCalledOnce()
  })

  it('goes on while it is on, or our server can’t be reached, and asks again sooner then', async () => {
    await watched(true)
    await pass(60 * 60_000)
    expect(api.getDirectAccess).toHaveBeenCalledTimes(1)
    api.getDirectAccess.mockRejectedValue(new Error('offline'))
    await pass(60 * 60_000)
    expect(api.getDirectAccess).toHaveBeenCalledTimes(2)
    expect((await talks()).setSubscribed).toHaveBeenCalledWith(true)
    api.getDirectAccess.mockResolvedValue({ devices: [] })
    await pass(5 * 60_000)
    expect(api.getDirectAccess).toHaveBeenCalledTimes(3)
    expect(said().at(-1)).toBe('')
  })

  it('asks at once when LiveKit reconnects, which is how a removed phone looks from here', async () => {
    await watched(true)
    await pass(2 * 60_000)
    const publication = await talks()
    api.getDirectAccess.mockResolvedValue({ devices: [] })
    room().emit('reconnecting')
    await pass(1_000)
    over(publication)
  })

  it('learns it with a new connection too', async () => {
    await watched(true)
    await pass(1_000)
    api.getMediaToken.mockResolvedValue({ token: 'jwt', wsUrl: 'wss://test', nursery: { id: 'm', displayName: 'Maya' } })
    const first = room()
    first.state = 'disconnected'
    first.emit('disconnected', 2)
    await pass(60_000)
    expect(room()).not.toBe(first)
    await joins('mom:video')
    expect((await talks()).setSubscribed).not.toHaveBeenCalled()
    expect(said()).toEqual([])
  })

  it('lets go of its speaker when this iPad is removed', async () => {
    await watched(true)
    await talks()
    api.getMediaToken.mockRejectedValue(new MonitorApiError(401, 'Removed'))
    const first = room()
    first.state = 'disconnected'
    first.emit('disconnected', 2)
    expect(FakeContext.all.at(-1)!.state).not.toBe('closed')
    await pass(60_000)
    expect(FakeContext.all.at(-1)!.state).toBe('closed')
  })
})

it('goes on sending the hiss while a phone turns the camera, and leaves the microphone alone', async () => {
  const publisher = await watched(true)
  const publication = await talks()
  room().emit('subscribed', { mediaStreamTrack: {}, getReceiverStats: async () => ({ bytesReceived: performance.now() }) }, publication)
  const opened = liveKit.module.createLocalAudioTrack.mock.calls.length
  const done = publisher.turnCamera('environment')
  await pass(2_000)
  expect(await done).toBeNull()
  expect(publisher.camera.value.facing).toBe('environment')
  expect(liveKit.replaceTrack.mock.calls).toEqual([[hiss]])
  expect(liveKit.module.createLocalAudioTrack).toHaveBeenCalledTimes(opened)
  expect(said().at(-1)).toBe('busy-alive')
  room().emit('unpublished', publication)
  await pass(1_000)
  expect(liveKit.replaceTrack.mock.calls).toEqual([[hiss], [microphone]])
})

it('says again and again that its microphone works, each time anew, and nothing else', async () => {
  await watched(true)
  await pass(12_000)
  expect(said()).toEqual(['ready'])
  const publication = await talks()
  room().emit('subscribed', { mediaStreamTrack: {}, getReceiverStats: async () => ({ bytesReceived: performance.now() }) }, publication)
  const beats = () => (room().localParticipant.setAttributes.mock.calls as [{ talkBeat?: string }][]).flatMap(([{ talkBeat }]) => talkBeat ?? [])
  const first = beats().length
  await pass(4_000)
  expect(beats()).toHaveLength(first)
  await pass(11_500)
  expect(beats()).toHaveLength(first + 3)
  expect(new Set(beats()).size).toBe(first + 3)
  // One that fails is said again sooner.
  room().localParticipant.setAttributes.mockRejectedValueOnce(new Error('timed out'))
  await pass(6_000)
  expect(beats().length).toBe(first + 5)
  room().emit('unpublished', publication)
  await pass(1_000)
  const last = beats().length
  await pass(12_000)
  expect(beats()).toHaveLength(last)
  expect(said().at(-1)).toBe('ready')
})

it('no longer says so once its microphone is dead', async () => {
  await watched(true)
  const publication = await talks()
  room().emit('subscribed', { mediaStreamTrack: {}, getReceiverStats: async () => ({ bytesReceived: performance.now() }) }, publication)
  const before = said().length
  FakeContext.microphone = 0
  await pass(12_000)
  expect(said().slice(before).at(-1)).toBe('busy')
  expect(said().slice(before).filter(state => state === 'busy')).toHaveLength(1)
})

it('says again what phones may not have been told', async () => {
  await watched(true)
  const publication = await talks()
  room().localParticipant.setAttributes.mockRejectedValueOnce(new Error('timed out'))
  room().emit('unpublished', publication)
  await pass(500)
  const before = said().length
  await pass(1_500)
  expect(said().slice(before)).toEqual(['ready'])
  room().emit('reconnected')
  await pass(10)
  expect(said().slice(before)).toEqual(['ready', 'ready'])
})
