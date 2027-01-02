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
  allowed: true,
  ticket: (_ticket: object): void => undefined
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
  openHomeRoom: (options: { ticket: (ticket: object) => void }, events: RoomSourceEvents) => {
    home.events = events
    home.ticket = options.ticket
    return {
      join: async () => undefined, leave: () => undefined, startAudio: async () => undefined, setPictureWanted: () => undefined,
      soundBytes: async () => home.bytes += 100, microphoneLevel: () => home.direct ? home.said : null, direct: () => home.direct,
      soundEnergy: async () => home.energy === null ? null : home.energy === 'grows' ? ++home.played : home.played,
      leaveDirect: () => { home.left++; return home.canLeave }, stayDirect: () => { home.stays++ }
    }
  }
}))

const web = { loudness: 0, graphs: 0, state: 'running' }
vi.mock('../utils/pushAddress', async original => ({ ...await original<typeof import('../utils/pushAddress')>(), canHavePush: () => true }))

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
import { useNoticesOffered } from '../composables/useNoticeSettings'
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
  const page = mount(defineComponent({ setup() { viewer = useMonitorViewer(); watch = useRoomWatch(viewer); return () => null } }))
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
  return { viewer, watch, element, pass, unmount: () => page.unmount() }
}

it('learns from its ticket whether alerts are offered, as at home it may never ask for a token', async () => {
  await listen()
  const offered = useNoticesOffered(() => ({ deviceId: 'phone' }))
  expect(offered.value).toBe(false)
  home.ticket({ enabled: true, alerts: true })
  expect(offered.value).toBe(true)
  home.ticket({ enabled: true })
  expect(offered.value).toBe(false)
})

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

  describe('a moment of sound does not make it forget a real loss', () => {
    /** One second of the night: what the nursery is like, and whether this phone plays it. */
    const second = async (pass: (seconds: number) => Promise<number>, loud: boolean, plays = false) => {
      home.said = loud ? 0.1 : 2 / 32767
      if (plays) works()
      else nothing()
      await pass(1)
    }
    const cries = async (pass: (seconds: number) => Promise<number>, forSeconds: number, each: () => void) => {
      for (let at = 0; at < forSeconds; at++) {
        await second(pass, at % 8 < 5)
        each()
      }
    }
    const begin = async () => {
      works()
      const { watch, pass } = await listen()
      await pass(60)
      return { watch, pass }
    }

    it.each([[0], [1]])('cries with pauses, after %s s of sound', async blip => {
      const { watch, pass } = await begin()
      for (let at = 0; at < 20; at++) await second(pass, true)
      if (blip) await second(pass, true, true)
      let at = 0
      let told = 0
      let rang = 0
      const stops: number[] = []
      await cries(pass, 900, () => {
        at++
        if (watch.lostSince.value !== null) told ||= at
        if (rings(watch)) rang ||= at
        else if (rang) stops.push(at)
      })
      expect(told).toBeGreaterThan(0)
      expect(told).toBeLessThanOrEqual(42)
      expect(rang).toBeGreaterThan(0)
      expect(rang).toBeLessThanOrEqual(132)
      expect(stops).toEqual([])
    })

    it('cries with pauses from the first moment, without an earlier fault', async () => {
      const { watch, pass } = await begin()
      const seconds: number[] = []
      let at = 0
      await cries(pass, 300, () => { at++; if (rings(watch)) seconds.push(at) })
      expect(seconds[0]).toBeLessThanOrEqual(132)
      expect(seconds).toHaveLength(301 - seconds[0]!)
    })

    it('a ring that went quiet with the room comes back with the next cries', async () => {
      const { watch, pass } = await begin()
      for (let at = 0; at < 150; at++) await second(pass, true)
      expect(rings(watch)).toBe(true)
      await second(pass, true, true)
      for (let at = 0; at < 300; at++) await second(pass, false)
      expect(toldOrRings(watch)).toBe(false)
      let at = 0
      const silent: number[] = []
      await cries(pass, 300, () => { at++; if (!rings(watch)) silent.push(at) })
      expect(silent.length).toBeLessThan(5)
      expect(Math.max(...silent)).toBe(silent.length)
    })

    it('17 s of nothing, 1 s of sound, 2 s of quiet, over and over', async () => {
      const { watch, pass } = await begin()
      let rang = 0
      let ringing = 0
      for (let at = 1; at <= 600; at++) {
        const of = at % 20
        await second(pass, of < 18, of === 17)
        if (rings(watch)) { rang ||= at; ringing++ }
      }
      expect(rang).toBeGreaterThan(0)
      expect(rang).toBeLessThanOrEqual(140)
      expect(ringing / (600 - rang)).toBeGreaterThan(0.6)
    })

    it('single seconds of sound do not start the count over', async () => {
      const { watch, pass } = await begin()
      let at = 0
      for (; at < 60 && !watch.silentHere.value; at++) await second(pass, true, at % 7 === 6)
      expect(at).toBeLessThan(20)
    })

    it('a cry that was played ends it: a word from the iPad that comes late does not bring it back', async () => {
      const { watch, pass } = await begin()
      for (let at = 0; at < 60; at++) await second(pass, true)
      expect(watch.lostSince.value).not.toBeNull()
      await second(pass, true, true)
      for (let at = 0; at < 5; at++) await second(pass, false)
      // The repair works: this cry is heard.
      for (let at = 0; at < 3; at++) await second(pass, true, true)
      for (let at = 0; at < 200; at++) await second(pass, false)
      for (let at = 0; at < 4; at++) {
        await second(pass, true)
        expect(watch.silentHere.value || toldOrRings(watch)).toBe(false)
      }
    })

    it('silent again within a minute, it is told without a new wait for the repairs', async () => {
      const { watch, pass } = await begin()
      for (let at = 0; at < 20; at++) await second(pass, true)
      expect(watch.silentHere.value).toBe(true)
      await second(pass, true, true)
      await second(pass, false)
      await second(pass, true, true)
      for (let at = 0; at < 25; at++) await second(pass, false)
      expect(watch.silentHere.value).toBe(false)
      for (let at = 0; at < 20 && !watch.silentHere.value; at++) await second(pass, true)
      expect(watch.silentHere.value).toBe(true)
      await second(pass, true)
      expect(watch.lostSince.value).not.toBeNull()
    })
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

/**
 * Decides second by second what the nursery sounds like, what the iPad says of
 * it, and what this phone really plays, and knows the truth the page has to
 * find out. `npx vitest run tests/deafPhone.test.ts -t truth` with SIM_RUNS=1000
 * tries many more nights than the few that run every time.
 */
describe('against a night that knows the truth', () => {
  const RUNS = Number(process.env.SIM_RUNS ?? 12)
  const FROM = Number(process.env.SIM_FROM ?? 1)
  const SECONDS = 1_200
  /** How much later than 30 s and 2 minutes, or than the 8th loud second, which it takes to be sure. */
  const LATE = 12
  type Kind = 'silent' | 'hiss' | 'loud'

  const random = (seed: number) => () => {
    seed = seed + 0x6D2B79F5 | 0
    let t = Math.imul(seed ^ seed >>> 15, 1 | seed)
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t
    return ((t ^ t >>> 14) >>> 0) / 4_294_967_296
  }

  const night = async (seed: number) => {
    const next = random(seed)
    const chance = (of: number) => next() < of
    const between = (least: number, most: number) => least + Math.floor(next() * (most - least + 1))
    Object.assign(home, { said: 0.1, bytes: 0, energy: 'grows', played: 0, canLeave: false })
    Object.assign(web, { loudness: 0.1, graphs: 0, state: 'running' })
    const { watch, element, pass, unmount } = await listen()
    await pass(30)

    let sounds: Kind[] = []
    /** A stretch of the night. */
    const plan = () => {
      const pick = next()
      const quiet: Kind = chance(0.75) ? 'silent' : 'hiss'
      if (pick < 0.3) sounds = Array(between(20, 300)).fill(quiet)
      else if (pick < 0.65) {
        const [cry, rest] = [between(1, 9), between(1, 12)]
        for (let left = between(20, 240); left > 0; left -= cry + rest) sounds.push(...Array(cry).fill('loud'), ...Array(rest).fill(quiet))
      } else if (pick < 0.85) sounds = Array(between(10, 200)).fill('loud')
      else for (let left = between(20, 120); left > 0; left--) sounds.push(chance(0.2) ? 'loud' : quiet)
    }
    let fault: { graphs: number; element: boolean; heals: number; flickers: number } | null = null
    let graphs = 0
    let call = 0
    let lag = 0
    const said: Kind[] = []

    // The truth.
    let lastPlayed = 0
    let missed: number[] = []
    let lastLoudPlayed = true
    let sincePlayed = 99
    let rung = false
    /** Since sound last stayed for 10 seconds, or first came after a sleep. */
    let loss = { from: 0, loud: 0, played: 0, unrung: 0 }
    let steadyFrom = 0
    let slept = false
    const wrong: string[] = []
    let awayUntil = -99
    let worst = 0
    for (let at = 1; at <= SECONDS; at++) {
      if (!sounds.length) plan()
      const kind = sounds.shift()!
      if (!fault && chance(1 / 90)) {
        fault = { graphs: chance(0.5) ? between(1, 3) : Infinity, element: chance(0.4), heals: chance(0.5) ? at + between(5, 400) : Infinity, flickers: chance(0.4) ? 0.06 : 0 }
        graphs = web.graphs
      }
      if (fault && (at >= fault.heals || web.graphs - graphs >= fault.graphs)) fault = null
      // A repair may last for no more than a moment.
      if (!fault && sincePlayed < 3 && chance(0.02)) { fault = { graphs: Infinity, element: false, heals: at + between(100, 900), flickers: 0.03 }; graphs = web.graphs }
      if (call) call--
      else if (chance(1 / 500)) call = between(5, 150)
      if (chance(1 / 600)) {
        vi.setSystemTime(Date.now() + between(11, 3_600) * 1_000)
        awayUntil = at
        slept = true
      }
      if (call) awayUntil = at
      web.state = call ? 'suspended' : 'running'
      const works = !fault || (element.muted ? false : fault.element) || chance(fault.flickers)
      const out = works && !call && kind !== 'silent'
      const loudness = kind === 'loud' ? 0.1 : 4 / 32767
      web.loudness = out ? loudness : 0
      home.energy = out ? 'grows' : 'stands'
      // The iPad speaks once a second, now and then a second or two late, or not at all.
      if (chance(0.05)) lag = between(0, 2)
      said.push(kind)
      const word = said[Math.max(0, said.length - 1 - lag)]!
      home.said = chance(0.02) ? null : word === 'loud' ? 0.1 : word === 'hiss' ? 4 / 32767 : 2 / 32767

      const played = out
      if (played) {
        if (sincePlayed > 2) steadyFrom = at
        if (slept || at - steadyFrom >= 10) loss = { from: at, loud: 0, played: 0, unrung: 0 }
        slept = false
        lastPlayed = at
        missed = []
        sincePlayed = 0
      } else sincePlayed++
      // Just after a call or a sleep the page can't tell yet what comes out.
      const measured = at - awayUntil > 2
      if (kind === 'loud' && (measured || !played)) lastLoudPlayed = played
      // What the page can know of it: the iPad said so, and nothing came out.
      if (!played && measured && home.said === 0.1) missed.push(at)
      const sure = missed[7]
      await pass(1)
      const told = watch.lostSince.value !== null
      rung = rings(watch)

      const say = (what: string) => wrong.push(`seed ${seed}, second ${at}: ${what}`)
      const since = sure !== undefined ? at - Math.max(lastPlayed + 30, sure, awayUntil) : -Infinity
      const ringSince = sure !== undefined ? at - Math.max(lastPlayed + 120, sure, awayUntil) : -Infinity
      if (!told && since > 0) worst = Math.max(worst, since)
      if (!rung && ringSince > 0) worst = Math.max(worst, ringSince)
      if (since > LATE && !told) say('a loss is not told')
      if (ringSince > LATE && !rung) say('a loss does not ring')
      // The page hears of it a look later.
      if (watch.silentHere.value && (told || rung) && lastLoudPlayed && sincePlayed > 2) say('told or rings, though every loud second was played')
      // Moments of sound in between don't make a loss a working monitor.
      if (kind === 'loud' && !call) loss.loud++
      if (played) loss.played++
      if (rung || (played && at - steadyFrom >= 2)) loss.unrung = 0
      else if (kind === 'loud' && !played && measured && at - loss.from > 120) loss.unrung++
      // More blips than that can't be told from a phone that works and an iPad whose word comes late.
      if (loss.unrung > 30 && loss.played <= loss.loud / 12) say('hardly anything was played for over 2 minutes, and it never rang')
    }
    unmount()
    return { wrong, worst }
  }
  const rings = (watch: ReturnType<typeof useRoomWatch>) => watch.goneSince.value !== null && Date.now() - watch.goneSince.value >= 120_000

  it('never misses a loss, and never makes one up', async () => {
    const wrong: string[] = []
    let worst = 0
    for (let seed = FROM; seed < FROM + RUNS; seed++) {
      vi.setSystemTime(new Date('2027-01-11T22:00:00'))
      const found = await night(seed)
      wrong.push(...found.wrong.slice(0, 1))
      worst = Math.max(worst, found.worst)
    }
    if (process.env.SIM_RUNS) console.log(`${RUNS} nights, ${wrong.length} wrong, at most ${worst} s late`)
    expect(wrong.slice(0, 20)).toEqual([])
  }, 3_600_000)
})
