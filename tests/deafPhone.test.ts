// @vitest-environment happy-dom
import { enableAutoUnmount, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, ref } from 'vue'
import type { RoomSourceEvents } from '../utils/roomSource'

// Sound arrives, the iPad says its microphone hears it, and Web Audio says it
// runs, but what goes to the speaker is exact zeros.

const home = vi.hoisted(() => ({
  events: null as unknown as RoomSourceEvents, said: 0.1 as number | null, bytes: 0,
  /** Whether the browser says it played sound through the element; null where it says nothing. */
  energy: null as 'grows' | 'stands' | null, played: 0, direct: true, canLeave: true, left: 0, stays: 0,
  /** Whether the browser lets the element play without a tap. */
  allowed: true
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
      leaveDirect: () => { home.left++; return home.canLeave }, stayDirect: () => { home.stays++ }
    }
  }
}))

const web = { loudness: 0, graphs: 0, state: 'running' }
class Context {
  get state() { return web.state }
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
  Object.assign(home, { said: 0.1, bytes: 0, energy: null, played: 0, direct: true, canLeave: true, left: 0, stays: 0, allowed: true })
  Object.assign(web, { loudness: 0, graphs: 0, state: 'running' })
})
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })

const track = () => home.events.track({ kind: 'audio', mediaStreamTrack: {} as MediaStreamTrack, attach: vi.fn(), detach: vi.fn() })
const listen = async () => {
  let viewer!: ReturnType<typeof useMonitorViewer>
  let watch!: ReturnType<typeof useRoomWatch>
  mount(defineComponent({ setup() { viewer = useMonitorViewer(); watch = useRoomWatch(viewer); return () => null } }))
  const element = document.createElement('audio')
  let paused = !home.allowed
  Object.defineProperty(element, 'paused', { get: () => paused })
  // Muted, it may always play; unmuted without a tap, the browser stops it.
  element.play = async () => { if (!home.allowed) { paused = true; throw new Error('NotAllowedError') } paused = false }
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

describe('where the browser stops the element for want of a tap', () => {
  it('offers the tap, and one tap plays the room through the element', async () => {
    home.allowed = false
    const { viewer, element, pass } = await listen()
    home.energy = 'stands'
    await pass(16)
    expect(element.paused).toBe(true)
    expect(viewer.soundHold.value).toMatchObject({ tap: true })
    expect(viewer.audioBlocked.value).toBe(true)
    home.allowed = true
    home.energy = 'grows'
    await viewer.enableAudio()
    await pass(3)
    expect(element.paused).toBe(false)
    expect(element.muted).toBe(false)
    expect(viewer.audioBlocked.value).toBe(false)
    expect(viewer.soundHold.value).toBeNull()
  })

  it('moves on to LiveKit when nobody taps', async () => {
    home.allowed = false
    const { viewer, pass } = await listen()
    home.energy = 'stands'
    await pass(25)
    expect(home.left).toBe(1)
    expect(viewer.soundHold.value).toMatchObject({ tap: true })
  })
})

it('takes the move to LiveKit back when the sound recovers first', async () => {
  const { pass } = await listen()
  home.energy = 'stands'
  await pass(22)
  expect(home.left).toBe(1)
  expect(home.stays).toBe(0)
  home.energy = 'grows'
  await pass(3)
  expect(home.stays).toBeGreaterThan(0)
})

describe('counts as lost what arrives and can’t be played here', () => {
  const nothing = () => { web.loudness = 0; home.energy = 'stands' }
  const seconds = (since: number | null | undefined) => since ? Math.round((Date.now() - since) / 1_000) : null

  it('from the last sound really played: told at 30 s, and gone for the ring from there', async () => {
    web.loudness = 0.1
    const { watch, pass } = await listen()
    await pass(60)
    nothing()
    const last = Date.now()
    await pass(28)
    expect(watch.lostSince.value).toBeNull()
    await pass(4)
    expect(Math.abs(watch.lostSince.value!.getTime() - last)).toBeLessThan(1_500)
    await pass(90)
    expect(seconds(watch.goneSince.value)).toBeGreaterThanOrEqual(120)
    expect(seconds(watch.goneSince.value)).toBeLessThan(124)
    expect(watch.silentHere.value).toBe(true)
    // It has to stay to count as back, but is told at once.
    web.loudness = 0.1
    home.energy = 'grows'
    await pass(35)
    expect(watch.lostSince.value).toBeNull()
    expect(watch.goneSince.value).toBeNull()
    expect(watch.silentHere.value).toBe(false)
    expect(watch.gap.value).toMatchObject({ kind: 'lost', until: expect.any(Number) })
  })

  it('also when it never played, from when the room was opened', async () => {
    const opened = Date.now()
    const { watch, pass } = await listen()
    nothing()
    await pass(33)
    expect(Math.abs(watch.lostSince.value!.getTime() - opened)).toBeLessThan(1_500)
  })

  it('never for a quiet nursery, however long, nor for a gap that was mended in time', async () => {
    web.loudness = 0.1
    const { watch, pass } = await listen()
    await pass(20)
    home.said = 2 / 32767
    nothing()
    for (let minute = 0; minute < 10; minute++) {
      await pass(60)
      expect(watch.lostSince.value).toBeNull()
      expect(watch.goneSince.value).toBeNull()
      expect(watch.quietFor.value).toBeNull()
    }
    home.said = 0.1
    web.loudness = 0.1
    await pass(5)
    nothing()
    await pass(10)
    web.loudness = 0.1
    home.energy = 'grows'
    await pass(60)
    expect(watch.lostSince.value).toBeNull()
    expect(watch.goneSince.value).toBeNull()
  })

  it('not while the parent has muted the room', async () => {
    web.loudness = 0.1
    const { viewer, watch, pass } = await listen()
    await pass(20)
    viewer.setMuted(true)
    nothing()
    await pass(300)
    expect(watch.lostSince.value).toBeNull()
    expect(watch.goneSince.value).toBeNull()
  })

  const works = () => { web.loudness = 0.1; home.energy = 'grows' }
  const quietRoom = () => { home.said = 2 / 32767; nothing() }
  type Watch = ReturnType<typeof useRoomWatch>
  const rings = (watch: Watch) => (seconds(watch.goneSince.value) ?? 0) >= 120
  const toldOrRings = (watch: Watch) => watch.lostSince.value !== null || rings(watch)
  /** Passes the time second by second until `done`; returns how many seconds that took. */
  const until = async (pass: (seconds: number) => Promise<number>, done: () => boolean, most: number) => {
    for (let second = 0; second < most; second++) {
      if (done()) return second
      await pass(1)
    }
    return most
  }

  it.each([[1], [5]])('not once it was mended and the nursery then goes silent, after %s s of sound', async sound => {
    works()
    const { watch, pass } = await listen()
    await pass(60)
    nothing()
    await until(pass, () => watch.silentHere.value, 20)
    works()
    await pass(sound)
    // What the iPad says of its microphone may come a moment late.
    nothing()
    await pass(2)
    quietRoom()
    await pass(1)
    expect(watch.silentHere.value).toBe(false)
    expect(await until(pass, () => toldOrRings(watch) || watch.quietFor.value !== null, 600)).toBe(600)
  })

  it('still when it was not mended, however quiet the nursery gets', async () => {
    works()
    const { watch, pass } = await listen()
    await pass(60)
    nothing()
    const last = Date.now()
    await until(pass, () => watch.silentHere.value, 20)
    quietRoom()
    await until(pass, () => rings(watch), 300)
    expect(Date.now() - last).toBeGreaterThanOrEqual(119_000)
    expect(Date.now() - last).toBeLessThan(124_000)
  })

  describe.each([
    ['a call', async (pass: (seconds: number) => Promise<number>) => { web.state = 'suspended'; await pass(300); web.state = 'running' }],
    ['a sleep', async () => { vi.setSystemTime(Date.now() + 3_600_000) }],
    ['a silent hour', async (pass: (seconds: number) => Promise<number>) => { quietRoom(); await pass(3_600); home.said = 0.1 }]
  ])('after %s', (_, away) => {
    it('tells and rings nothing while the first repairs have their chance', async () => {
      works()
      const { watch, pass } = await listen()
      await pass(60)
      nothing()
      await away(pass)
      expect(await until(pass, () => watch.silentHere.value || toldOrRings(watch), 30)).toBeLessThan(15)
      for (let second = 0; second < 8; second++) {
        expect(toldOrRings(watch)).toBe(false)
        await pass(1)
      }
      works()
      expect(await until(pass, () => toldOrRings(watch), 200)).toBe(200)
    }, 30_000)

    it('tells and rings after 10 seconds when nothing helped, and goes on', async () => {
      works()
      const { watch, pass } = await listen()
      await pass(60)
      nothing()
      await away(pass)
      await until(pass, () => watch.silentHere.value, 30)
      const wait = await until(pass, () => watch.lostSince.value !== null && rings(watch), 60)
      expect(wait).toBeGreaterThan(8)
      expect(wait).toBeLessThanOrEqual(10)
      for (let second = 0; second < 120; second++) {
        await pass(1)
        expect(watch.lostSince.value !== null && rings(watch)).toBe(true)
      }
    }, 30_000)
  })

  it('holds a loss back only once, also when the phone stops the page again and again', async () => {
    works()
    const { watch, pass } = await listen()
    await pass(60)
    nothing()
    await until(pass, () => watch.silentHere.value, 20)
    let told = 0
    for (let sleep = 0; sleep < 6; sleep++) {
      vi.setSystemTime(Date.now() + 90_000)
      await pass(1)
      if (toldOrRings(watch)) told++
    }
    expect(told).toBe(5)
  })

  it('names the time from which a sound can have been missed, not the last one before a silent stretch', async () => {
    works()
    const { watch, pass } = await listen()
    await pass(60)
    const before = Date.now()
    // The iPad's word comes a moment late here too.
    nothing()
    await pass(2)
    home.said = 2 / 32767
    await pass(7_200)
    home.said = 0.1
    const noise = Date.now()
    await until(pass, () => watch.lostSince.value !== null, 60)
    expect(Math.abs(watch.lostSince.value!.getTime() - noise)).toBeLessThan(2_000)
    expect(Math.abs(watch.gap.value!.from - noise)).toBeLessThan(2_000)
    // Quiet again, it is still the same loss.
    home.said = 2 / 32767
    await pass(300)
    expect(Math.abs(watch.lostSince.value!.getTime() - noise)).toBeLessThan(2_000)
    // Told no later than before: the last sound was long ago.
    expect(watch.goneSince.value).toBeLessThanOrEqual(before)
  }, 30_000)
})
