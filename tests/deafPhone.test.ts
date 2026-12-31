// @vitest-environment happy-dom
import { enableAutoUnmount, mount } from '@vue/test-utils'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { defineComponent, ref } from 'vue'
import type { RoomSourceEvents } from '../utils/roomSource'

// Sound arrives, the iPad says its microphone hears it, and Web Audio says it
// runs, but what goes to the speaker is exact zeros.

const home = vi.hoisted(() => ({
  events: null as unknown as RoomSourceEvents, said: 0.1 as number | null, bytes: 0,
  /** Whether the browser says it played sound through the element; null where it says nothing. */
  energy: null as 'grows' | 'stands' | null, played: 0, direct: true, canLeave: true, left: 0
}))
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
    return {
      join: async () => undefined, leave: () => undefined, startAudio: async () => undefined, setPictureWanted: () => undefined,
      soundBytes: async () => home.bytes += 100, microphoneLevel: () => home.direct ? home.said : null, direct: () => home.direct,
      soundEnergy: async () => home.energy === null ? null : home.energy === 'grows' ? ++home.played : home.played,
      leaveDirect: () => { home.left++; return home.canLeave }
    }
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

import TapToListen from '../components/monitor/TapToListen.vue'
import { useMonitorViewer } from '../composables/useMonitorViewer'
import { useRoomWatch } from '../composables/useRoomWatch'

enableAutoUnmount(afterEach)
beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('AudioContext', Context)
  vi.stubGlobal('MediaStream', class {})
  Object.assign(home, { said: 0.1, bytes: 0, energy: null, played: 0, direct: true, canLeave: true, left: 0 })
  Object.assign(web, { loudness: 0, graphs: 0 })
})
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })

const track = () => home.events.track({ kind: 'audio', mediaStreamTrack: {} as MediaStreamTrack, attach: vi.fn(), detach: vi.fn() })
const listen = async () => {
  let viewer!: ReturnType<typeof useMonitorViewer>
  let watch!: ReturnType<typeof useRoomWatch>
  mount(defineComponent({ setup() { viewer = useMonitorViewer(); watch = useRoomWatch(viewer); return () => null } }))
  const element = document.createElement('audio')
  Object.defineProperty(element, 'paused', { value: false })
  element.play = async () => undefined
  viewer.setAudioElement(element)
  await viewer.connect()
  track()
  /** Passes the time, and counts the looks at which the room was called heard. */
  const pass = async (seconds: number) => {
    let live = 0
    for (let i = 0; i < seconds; i++) {
      await vi.advanceTimersByTimeAsync(1_000)
      if (watch.heard.value === 'live' && !viewer.audioBlocked.value) live++
    }
    return live
  }
  return { viewer, watch, element, pass }
}

it('mends it without a tap, and calls nothing heard until there is sound', async () => {
  const { viewer, pass } = await listen()
  expect(await pass(9)).toBe(0)
  expect(viewer.soundHold.value).toMatchObject({ taken: false, tap: false })
  expect(web.graphs).toBe(2)
  web.loudness = 0.1
  expect(await pass(5)).toBeGreaterThan(2)
  expect(viewer.audioBlocked.value).toBe(false)
  expect(viewer.soundHold.value).toBeNull()
  expect(home.left).toBe(0)
})

it('plays the room through the element where a new graph gives zeros too', async () => {
  const { viewer, element, pass } = await listen()
  home.energy = 'grows'
  expect(element.muted).toBe(true)
  await pass(20)
  expect(element.muted).toBe(false)
  expect(viewer.audioBlocked.value).toBe(false)
  expect(await pass(300)).toBe(300)
  expect(web.graphs).toBe(2)
  expect(home.left).toBe(0)
  viewer.setMuted(true)
  expect(element.muted).toBe(true)
})

it.each([['stands'], [null]] as const)('moves to LiveKit where the element gives nothing that can be measured (%s)', async energy => {
  const { viewer, element, pass } = await listen()
  home.energy = energy
  expect(await pass(25)).toBe(0)
  expect(home.left).toBe(1)
  expect(viewer.audioBlocked.value).toBe(true)
  home.direct = false
  web.loudness = 0.1
  track()
  expect(await pass(5)).toBeGreaterThan(2)
  expect(element.muted).toBe(true)
  // A new connection that begins directly goes there at once.
  home.direct = true
  track()
  expect(home.left).toBe(2)
})

it.each([[true], [false]])('says plainly when nothing helps, whatever is tapped, and never calls it heard (LiveKit there: %s)', async there => {
  home.canLeave = there
  const { viewer, pass } = await listen()
  expect(await pass(60)).toBe(0)
  expect(viewer.soundHold.value).toMatchObject({ tap: true, broken: true })
  const words = mount(TapToListen, { props: { sound: true, alarm: false, hold: viewer.soundHold.value } }).text()
  expect(words).toContain('This device can’t play the sound')
  expect(words).toContain('You hear nothing now')
  for (let i = 0; i < 4; i++) {
    void viewer.enableAudio()
    expect(await pass(15)).toBe(0)
    expect(viewer.audioBlocked.value).toBe(true)
    expect(viewer.soundHold.value).not.toBeNull()
  }
  await pass(60)
  const before = web.graphs
  expect(await pass(300)).toBe(0)
  expect(web.graphs - before).toBeLessThan(15)
  web.loudness = 0.1
  await pass(3)
  expect(viewer.audioBlocked.value).toBe(false)
})

it('does not look well when it keeps happening, until sound has stayed', async () => {
  const { viewer, pass } = await listen()
  await pass(9)
  web.loudness = 0.1
  await pass(5)
  web.loudness = 0
  home.energy = 'grows'
  expect(await pass(12)).toBeLessThan(2)
  expect(viewer.soundHold.value).toMatchObject({ again: true, plays: true })
  expect(viewer.audioBlocked.value).toBe(true)
  await pass(17)
  expect(viewer.audioBlocked.value).toBe(false)
})

it('takes a room too quiet to tell for no fault', async () => {
  // A room this quiet may well come out as zeros once encoded.
  home.said = 2 / 32767
  const { viewer, pass } = await listen()
  await pass(60)
  expect(viewer.audioBlocked.value).toBe(false)
  expect(web.graphs).toBe(1)
})
