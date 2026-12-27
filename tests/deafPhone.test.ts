// @vitest-environment happy-dom
import { enableAutoUnmount, mount } from '@vue/test-utils'
import { afterEach, expect, it, vi } from 'vitest'
import { defineComponent, ref } from 'vue'
import type { RoomSourceEvents } from '../utils/roomSource'

// Sound arrives, the iPad says its microphone hears it, and Web Audio says it
// runs, but what goes to the speaker is exact zeros.

const home = vi.hoisted(() => ({ events: null as unknown as RoomSourceEvents, said: 0.1 as number | null }))
vi.mock('livekit-client', () => ({ Room: class {}, RoomEvent: {}, DisconnectReason: {}, Track: { Kind: {} } }))
vi.mock('../composables/useMonitorCredential', () => ({
  useMonitorCredential: () => ({ credential: ref({ deviceId: 'phone', secret: 's', role: 'member', monitorId: 'm', householdId: 'h', displayName: 'Phone' }), ready: ref(true), error: ref(null), load: async () => undefined })
}))
vi.mock('../utils/monitorApi', async original => ({
  ...await original<typeof import('../utils/monitorApi')>(), getNurseries: async () => ({}),
  getMediaToken: async () => ({ token: 'jwt', wsUrl: 'wss://test', direct: true, nursery: { id: 'm', displayName: 'Maya' }, nurseryCount: 1 })
}))
vi.mock('../utils/direct/homeRoom', () => ({
  directRemembered: () => ({ home: { id: 'm', displayName: 'Maya' }, away: false }),
  rememberDirect: () => undefined,
  openHomeRoom: (_options: unknown, events: RoomSourceEvents) => {
    home.events = events
    return { join: async () => undefined, leave: () => undefined, startAudio: async () => undefined, setPictureWanted: () => undefined, soundBytes: async () => 100, microphoneLevel: () => home.said }
  }
}))

const web = { loudness: 0, graphs: 0 }
class Context {
  state = 'running'
  destination = {}
  get currentTime() { return performance.now() / 1_000 }
  resume = async () => undefined
  close = async () => undefined
  private node(extra = {}) {
    const param = () => ({ value: 0, setTargetAtTime: () => undefined })
    return { connect: () => undefined, disconnect: () => undefined, gain: param(), threshold: param(), knee: param(), ratio: param(), attack: param(), release: param(), ...extra }
  }
  createMediaStreamSource() { web.graphs++; return this.node() }
  createGain() { return this.node() }
  createDynamicsCompressor() { return this.node() }
  createWaveShaper() { return this.node() }
  createAnalyser() { return this.node({ fftSize: 0, getFloatTimeDomainData: (samples: Float32Array) => samples.fill(web.loudness) }) }
}

import { useMonitorViewer } from '../composables/useMonitorViewer'

enableAutoUnmount(afterEach)
afterEach(() => { vi.unstubAllGlobals() })

it('says sound is blocked while the speaker gets only zeros, and a tap plays it afresh', async () => {
  vi.stubGlobal('AudioContext', Context)
  vi.stubGlobal('MediaStream', class {})
  let viewer!: ReturnType<typeof useMonitorViewer>
  mount(defineComponent({ setup() { viewer = useMonitorViewer(); return () => null } }))
  const element = document.createElement('audio')
  element.play = async () => undefined
  viewer.setAudioElement(element)
  await viewer.connect()
  home.events.track({ kind: 'audio', mediaStreamTrack: {} as MediaStreamTrack, attach: vi.fn(), detach: vi.fn() })
  const look = async (times: number) => { for (let i = 0; i < times; i++) await viewer.soundReceived() }

  // A room this quiet may well come out as zeros once encoded.
  home.said = 2 / 32767
  await look(20)
  expect(viewer.audioBlocked.value).toBe(false)
  home.said = 0.1
  await look(3)
  expect(viewer.audioBlocked.value).toBe(false)
  await look(10)
  expect(viewer.audioBlocked.value).toBe(true)

  const before = web.graphs
  web.loudness = 0.1
  await viewer.enableAudio()
  expect(web.graphs).toBe(before + 1)
  await look(10)
  expect(viewer.audioBlocked.value).toBe(false)
})
