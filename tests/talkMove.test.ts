// @vitest-environment happy-dom
import { mount } from '@vue/test-utils'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { defineComponent, h, ref } from 'vue'
import type { RoomSourceEvents } from '../utils/roomSource'
import { createTalkEars, type TalkLine } from '../utils/talk/talkLine'

// The room's sound goes another way while a parent talks: the real watching code
// and the real button, with a made-up microphone.

const home = vi.hoisted(() => ({ events: null as unknown as RoomSourceEvents, line: null as unknown }))
vi.mock('livekit-client', () => ({ Room: class {}, RoomEvent: {}, DisconnectReason: {}, Track: { Kind: {} } }))
vi.mock('../composables/useMonitorCredential', () => ({
  useMonitorCredential: () => ({ credential: ref({ deviceId: 'phone', secret: 's', role: 'member', monitorId: 'm', householdId: 'h', displayName: 'Phone' }), ready: ref(true), error: ref(null), load: async () => undefined })
}))
vi.mock('../composables/useNurseries', async original => ({
  ...await original<typeof import('../composables/useNurseries')>(),
  useNurseries: () => ({ list: ref({ nurseries: [] }), refusal: ref(null), refresh: async () => undefined, forget: () => undefined })
}))
vi.mock('../utils/talk/talkRoom', () => ({ createTalkRoom: () => ({ enter: async () => ({ send: async () => undefined }), rest: () => undefined, leave: () => undefined }) }))
vi.mock('../utils/direct/homeRoom', () => ({
  directRemembered: () => ({ home: { id: 'm', displayName: 'Maya' }, away: false }),
  rememberDirect: () => undefined,
  openHomeRoom: (_options: unknown, events: RoomSourceEvents) => {
    home.events = events
    return { join: async () => undefined, leave: () => undefined, setPictureWanted: () => undefined, soundBytes: async () => 0, talk: () => home.line }
  }
}))
import TalkButton from '../components/monitor/TalkButton.vue'
import { useMonitorViewer } from '../composables/useMonitorViewer'

class Peer {
  iceGatheringState = 'complete'
  connectionState = 'new'
  localDescription = { sdp: 'v=0\r\nm=audio 9 x\r\na=candidate:1 1 udp 1 192.168.1.20 5000 typ host\r\n' }
  addTransceiver() { return { sender: { replaceTrack: async () => undefined } } }
  async setLocalDescription() {}
  async getStats() { return new Map() }
  close() {}
}
const line = (path: TalkLine['path']): TalkLine => ({ path, iPad: () => 'ready', listen: createTalkEars().listen, say: () => true, nursery: () => 'ipad' })
const sound = () => ({ kind: 'audio' as const, mediaStreamTrack: {} as MediaStreamTrack, attach: vi.fn(), detach: vi.fn() })

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('AudioContext', undefined)
  vi.stubGlobal('RTCPeerConnection', Peer)
})
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })

it.each([['direct', 'livekit'], ['livekit', 'direct']] as const)('stays hushed from %s to %s until the microphone is off', async (from, to) => {
  const element = document.createElement('audio')
  const microphone = Object.assign(new EventTarget(), { readyState: 'live', stop: vi.fn(() => { expect(element.muted).toBe(true) }) })
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: async () => ({ getAudioTracks: () => [microphone] }) } })
  home.line = line(from)
  let viewer!: ReturnType<typeof useMonitorViewer>
  const page = mount(defineComponent({ setup() { viewer = useMonitorViewer(); return () => h(TalkButton, { viewer, name: 'Maya' }) } }), { attachTo: document.body })
  viewer.setAudioElement(element)
  await viewer.connect()
  const before = sound()
  home.events.track(before)
  await vi.advanceTimersByTimeAsync(1_000)
  expect(element.muted).toBe(false)
  page.find('button').element.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 1, button: 0, bubbles: true }))
  await vi.advanceTimersByTimeAsync(20)
  expect(element.muted).toBe(true)

  home.line = line(to)
  home.events.trackGone(before)
  home.events.track(sound())
  home.events.moved!()
  // What plays it may unmute it.
  element.muted = false
  element.dispatchEvent(new Event('volumechange'))
  expect(element.muted).toBe(true)
  expect(microphone.stop).not.toHaveBeenCalled()

  await vi.advanceTimersByTimeAsync(300)
  expect(microphone.stop).toHaveBeenCalled()
  expect(element.muted).toBe(false)
  expect(page.find('button').text()).toBe('They can’t hear you')
  page.unmount()
})
