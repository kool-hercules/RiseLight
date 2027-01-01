// @vitest-environment happy-dom
import { effectScope, nextTick, ref, type EffectScope } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createNightLightRuntime } from '../composables/useNightLight'
import { REMOTE_LIGHT_KEY, useRemoteLight } from '../composables/useRemoteLight'
import { useRoutineAudio } from '../composables/useRoutineAudio'
import { createDefaultSettings } from '../utils/settings'
import type { Settings } from '../types'
import { MemoryStorage } from './helpers/memoryStorage'

// A Friday. Story time 19:10, bedtime 19:30, sunrise 06:30, okay 07:00, idle 08:00.
const at = (day: number, hours: number, minutes = 0, seconds = 0) => new Date(2026, 9, day, hours, minutes, seconds)
const scopes: EffectScope[] = []
beforeEach(() => { vi.useFakeTimers() })
afterEach(() => {
  for (const scope of scopes.splice(0)) scope.stop()
  vi.useRealTimers()
})

const start = (time: Date, change: Partial<Settings> = {}, storage = new MemoryStorage()) => {
  vi.setSystemTime(time)
  const settings = ref({ ...createDefaultSettings(), ...change })
  const scope = effectScope()
  scopes.push(scope)
  const runtime = createNightLightRuntime(settings, { storage })
  runtime.restore()
  const light = scope.run(() => useRemoteLight(runtime, settings, storage))!
  runtime.startClock()
  scope.run(() => { scopes.push({ stop: runtime.stopClock } as EffectScope) })
  const shown = () => ({ state: light.state.value, level: Math.round(light.brightness.value * 1000) / 10, color: light.color.value })
  const go = async (time: Date) => { vi.setSystemTime(time); runtime.refresh(); await nextTick() }
  return { runtime, light, settings, storage, shown, go, pass: (ms: number) => vi.advanceTimersByTimeAsync(ms), change: light.part.change, now: light.part.now }
}
/** Never more than this much brighter or darker from one moment to the next. */
const smooth = async (room: ReturnType<typeof start>, seconds: number, most = 1.1) => {
  let last = room.shown().level
  let seen = 0
  for (let step = 0; step < seconds * 5; step++) {
    await room.pass(200)
    const { level } = room.shown()
    seen = Math.max(seen, Math.abs(level - last))
    last = level
  }
  expect(seen).toBeLessThanOrEqual(most)
}

describe('the light, changed from a phone', () => {
  it('is exactly the plan’s while no phone changes anything', async () => {
    const room = start(at(16, 19, 0))
    for (const time of [at(16, 19, 15), at(16, 19, 29), at(16, 22), at(17, 6, 40), at(17, 7, 10), at(17, 9)]) {
      await room.go(time)
      expect(room.light.color.value).toBe(room.runtime.displayColor.value)
      expect(room.light.brightness.value).toBe(room.runtime.displayBrightness.value)
      expect(room.light.state.value).toBe(room.runtime.currentState.value)
      expect(room.light.scene.value).toBeNull()
    }
    expect(room.storage.getItem(REMOTE_LIGHT_KEY)).toBeNull()
  })

  it('fades to a new brightness, saves none of it, and hands back at the sunrise with a fade', async () => {
    const room = start(at(16, 22))
    for (let level = 30; level <= 60; level += 10) expect(room.change({ level })).toBeNull()
    expect(room.now().level).toBe(60)
    expect(room.shown().level).toBe(20)
    await smooth(room, 9)
    expect(room.shown().level).toBe(60)
    expect(room.settings.value.brightness).toEqual(createDefaultSettings().brightness)
    await room.go(at(17, 6, 29, 59))
    expect(room.shown().level).toBe(60)
    await smooth(room, 12)
    expect(room.runtime.currentState.value).toBe('wake')
    expect(room.shown().level).toBeCloseTo(room.runtime.displayBrightness.value * 100, 0)
    expect(room.now().level).toBeNull()
  })

  it('allows only small steps, and never quite dark', () => {
    const room = start(at(16, 22))
    for (const level of [31, 9, 100, 0]) expect(room.change({ level })).toBe('value')
    expect(room.change({ level: 10 })).toBeNull()
    expect(room.change({ level: 4 })).toBe('value')
    expect(room.change({ level: 5 })).toBeNull()
  })

  it('leaves the sunrise and the colour of the morning alone', async () => {
    const room = start(at(17, 6, 40))
    expect(room.change({ level: 30 })).toBe('not-now')
    expect(room.change({ color: '#ffb347' })).toBe('not-now')
    await room.go(at(17, 7, 5))
    expect(room.change({ color: '#ffb347' })).toBe('not-now')
    expect(room.change({ level: 60 })).toBeNull()
  })

  it('takes only the colours it offers', async () => {
    const room = start(at(16, 22))
    expect(room.change({ color: '#00ff00' })).toBe('value')
    expect(room.change({ color: '#ffb347' })).toBeNull()
    await room.pass(200)
    expect(room.shown().color).not.toBe('#ffb347')
    await room.pass(5_000)
    expect(room.shown().color).toBe('#ffb347')
    expect(room.settings.value.colors.night).toBe('#ffe6c7')
  })

  it('goes off slowly with its picture, and comes back with the sunrise as planned', async () => {
    const room = start(at(16, 22))
    expect(room.change({ on: false })).toBeNull()
    expect(room.now()).toMatchObject({ phase: 'inactive', level: null, next: at(17, 6, 30).getTime() })
    expect(room.shown()).toMatchObject({ state: 'night', level: 20 })
    await smooth(room, 6)
    expect(room.shown()).toMatchObject({ state: 'inactive', level: 0 })
    await room.go(at(17, 6, 29, 59))
    await smooth(room, 6)
    expect(room.light.state.value).toBe('wake')
  })

  it('comes on slowly', async () => {
    const room = start(at(16, 22))
    room.change({ on: false })
    await room.pass(8_000)
    room.change({ on: true })
    expect(room.light.scene.value).toBe(0)
    await smooth(room, 6)
    expect(room.shown()).toMatchObject({ state: 'night', level: 20 })
  })

  it('switched on in the daytime makes way for story time', async () => {
    const room = start(at(16, 15))
    room.change({ on: true })
    expect(room.now()).toMatchObject({ phase: 'night', next: at(16, 19, 10).getTime() })
    await room.go(at(16, 19, 10))
    expect(room.runtime.currentState.value).toBe('bedtime')
    await room.go(at(16, 19, 31))
    expect(room.runtime.currentState.value).toBe('night')
  })

  it('does as the plan says at every later change, whatever a phone did', async () => {
    for (const [time, change] of [[at(16, 19, 15), { on: false }], [at(16, 19, 15), { level: 40 }], [at(16, 23), { on: false }], [at(16, 12), { on: true }]] as const) {
      const room = start(time)
      expect(room.change(change)).toBeNull()
      for (const [later, state] of [[at(17, 6, 45), 'wake'], [at(17, 7, 30), 'awake'], [at(17, 9), 'inactive'], [at(17, 19, 15), 'bedtime'], [at(17, 22), 'night']] as const) {
        await room.go(later)
        expect(room.runtime.currentState.value).toBe(state)
      }
      await room.pass(30_000)
      expect(room.shown().level).toBe(20)
    }
  })

  it('gives way at once to whoever changes it at the iPad', async () => {
    const room = start(at(16, 22))
    room.change({ level: 30 })
    await room.pass(400)
    room.settings.value = { ...room.settings.value, brightness: { ...room.settings.value.brightness, night: 50 } }
    expect(room.shown().level).toBe(50)
    room.change({ on: false })
    room.light.here()
    expect(room.shown()).toMatchObject({ state: 'inactive', level: 0 })
    expect(room.light.keepsAwake.value).toBe(false)
  })

  const nap = (time = at(16, 13)) => {
    const room = start(time)
    room.runtime.startNap(60)
    return room
  }
  it('gives a nap its wake-up back when it comes on again, also after the page is loaded again', async () => {
    for (const reload of [false, true]) {
      let room = nap()
      await room.go(at(16, 13, 10))
      expect(room.change({ on: false })).toBeNull()
      expect(room.runtime.currentState.value).toBe('inactive')
      await room.go(at(16, 13, 15))
      if (reload) room = start(at(16, 13, 15), {}, room.storage)
      expect(room.change({ on: true })).toBeNull()
      expect(room.runtime.override.value).toEqual({ kind: 'nap', start: at(16, 13).getTime(), minutes: 60 })
      for (const [time, state] of [[at(16, 13, 57), 'wake'], [at(16, 14, 1), 'awake'], [at(16, 14, 20), 'inactive']] as const) {
        await room.go(time)
        expect(room.runtime.currentState.value).toBe(state)
      }
    }
  })

  it('takes up the latest nap, not one before it', async () => {
    const room = nap()
    await room.go(at(16, 13, 2))
    room.change({ on: false })
    room.light.here()
    room.runtime.startNap(30)
    await room.go(at(16, 13, 3))
    room.change({ on: false })
    await room.go(at(16, 13, 4))
    room.change({ on: true })
    expect(room.runtime.override.value).toEqual({ kind: 'nap', start: at(16, 13, 2).getTime(), minutes: 30 })
    // And without anybody at the iPad in between.
    room.change({ on: false })
    room.runtime.startNap(45)
    room.change({ on: false })
    room.change({ on: true })
    expect(room.runtime.override.value).toMatchObject({ minutes: 45 })
  })

  // What "on" does at the iPad, as on main before phones could change anything.
  const MAIN = [[at(17, 6, 30), 'night'], [at(17, 7), 'wake'], [at(17, 8), 'awake'], [at(17, 9), 'inactive']] as const
  const PLANNED = [[at(16, 19, 10), 'night'], [at(16, 19, 30), 'bedtime'], ...MAIN] as const
  type Room = ReturnType<typeof start>
  type Nap = [hours: number, minutes: number, lasts: number]
  describe.each<[string, boolean, Nap, Date, Date, Nap?]>([
    ['hours later, for an early night', true, [16, 30, 120], at(16, 16, 45), at(16, 18)],
    ['hours later, without a plan', false, [16, 30, 120], at(16, 16, 45), at(16, 18)],
    ['in what would be its green', true, [17, 30, 60], at(16, 17, 40), at(16, 18, 32)],
    ['after an "off" in its green', true, [13, 0, 60], at(16, 14, 5), at(16, 14, 6)],
    ['after another nap ran out', true, [13, 0, 120], at(16, 13, 10), at(16, 14, 5), [13, 15, 30]],
    ['20 minutes later, without a plan', false, [18, 30, 90], at(16, 19, 15), at(16, 19, 35)],
    ['5 minutes and a second later', true, [16, 30, 120], at(16, 16, 45), new Date(2026, 9, 16, 16, 50, 1)],
    ['soon, but in its sunrise', true, [16, 0, 60], at(16, 16, 54), at(16, 16, 56)]
  ])('a nap is switched off, and the light on %s', (_, autoSchedule, first, off, on, second) => {
    it.each<[string, (room: Room, lit: boolean) => void, boolean]>([
      ['at the iPad', (room, lit) => { room.light.here(); if (lit) room.runtime.startNow(); else room.runtime.turnOffForNow() }, false],
      ['from a phone', (room, lit) => { expect(room.change({ on: lit })).toBeNull() }, true]
    ])('%s: a night, minute by minute', async (_, press, phone) => {
      const [hours, minutes, lasts] = first
      const room = start(at(16, hours, minutes), { autoSchedule })
      room.runtime.startNap(lasts)
      await room.go(off)
      press(room, false)
      expect(room.runtime.currentState.value).toBe('inactive')
      if (second) {
        await room.go(at(16, second[0], second[1]))
        room.light.here()
        room.runtime.startNap(second[2])
      }
      await room.go(on)
      press(room, true)
      // One that a phone switched on by day makes way for story time, unless it took over from the night of a nap.
      const tookOver = !second && on.getTime() < at(16, hours, minutes + lasts - 5).getTime()
      const expected = phone && autoSchedule && !tookOver ? PLANNED : MAIN
      for (let time = on.getTime(); time < at(17, 9).getTime(); time += 60_000) {
        await room.go(new Date(time))
        expect(`${new Date(time).toTimeString().slice(0, 5)} ${room.runtime.currentState.value}`)
          .toBe(`${new Date(time).toTimeString().slice(0, 5)} ${expected.find(([until]) => time < until.getTime())![1]}`)
      }
    })
  })

  it('goes on from where it was when the page is loaded again on the way, and never jumps up', async () => {
    const room = start(at(16, 22), { brightness: { ...createDefaultSettings().brightness, night: 5 } })
    for (let level = 15; level <= 55; level += 10) expect(room.change({ level })).toBeNull()
    await room.pass(2_000)
    const before = room.shown().level
    expect(before).toBeLessThan(20)
    const again = start(at(16, 22, 0, 5), {}, room.storage)
    expect(again.shown().level).toBe(before)
    await smooth(again, 12)
    expect(again.shown().level).toBe(55)
    expect(start(at(16, 22, 1), {}, room.storage).shown().level).toBe(55)
  })

  it('takes the darker of the two when it was on its way down, or off', async () => {
    const room = start(at(16, 22))
    for (const level of [30, 40, 50, 60]) room.change({ level })
    await room.pass(20_000)
    for (const level of [50, 40, 30]) room.change({ level })
    await room.pass(1_000)
    expect(room.shown().level).toBeGreaterThan(50)
    expect(start(at(16, 22, 0, 30), {}, room.storage).shown().level).toBe(30)
    room.change({ on: false })
    await room.pass(1_000)
    const dark = start(at(16, 22, 1), {}, room.storage)
    expect(dark.shown().level).toBe(0)
    await dark.pass(5_000)
    expect(dark.shown().state).toBe('inactive')
  })

  it('comes on slowly also when the page is loaded again on the way', async () => {
    const room = start(at(16, 22))
    room.change({ on: false })
    await room.pass(8_000)
    room.change({ on: true })
    const again = start(at(16, 22, 0, 10), {}, room.storage)
    expect(again.shown().level).toBe(0)
    await smooth(again, 6)
    expect(again.shown()).toMatchObject({ state: 'night', level: 20 })
  })

  it('is the same after the page is loaded again', async () => {
    const room = start(at(16, 22))
    room.change({ level: 30 })
    await room.pass(3_000)
    const again = start(at(16, 23), {}, room.storage)
    expect(again.shown().level).toBe(30)
    expect(again.light.keepsAwake.value).toBe(true)
    room.storage.setItem(REMOTE_LIGHT_KEY, '{"awake":true,"phase":{"key":"x","level":900}}')
    expect(start(at(16, 23), {}, room.storage).shown().level).toBe(20)
  })
})

describe('sound', () => {
  const withSound = (time: Date, change: Partial<Settings> = {}) => {
    const room = start(time, { ambientSound: 'white-noise' as never, chimeEnabled: true, ...change })
    const isPlaying = ref(false)
    const ambient = {
      isPlaying, prime: async () => true,
      selectSound: vi.fn(async () => { isPlaying.value = true; return true }),
      stopPlayback: vi.fn(() => { isPlaying.value = false })
    }
    const chime = { prime: async () => true, play: vi.fn(async () => true) }
    const scope = effectScope()
    scopes.push(scope)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    scope.run(() => useRoutineAudio({
      currentState: room.light.soundState, settings: room.settings, isArmed: room.runtime.isArmed, chime, ambient, mayChime: () => room.runtime.currentState.value === 'awake'
    }))
    return { ...room, ambient, chime, isPlaying }
  }

  it('goes on when a phone switches the light off, and stops in the morning as planned', async () => {
    const room = withSound(at(16, 19))
    await room.go(at(16, 19, 11))
    expect(room.isPlaying.value).toBe(true)
    room.change({ on: false })
    await nextTick()
    room.change({ on: true })
    await nextTick()
    room.change({ on: false })
    await room.go(at(16, 23))
    expect(room.ambient.stopPlayback).not.toHaveBeenCalled()
    expect(room.ambient.selectSound).toHaveBeenCalledTimes(1)
    await room.go(at(17, 6, 35))
    await room.go(at(17, 7, 1))
    expect(room.isPlaying.value).toBe(false)
    expect(room.chime.play).toHaveBeenCalledTimes(1)
  })

  it('plays the chime of a nap that was switched off and on again', async () => {
    const room = withSound(at(16, 13))
    room.runtime.startNap(60)
    await nextTick()
    room.change({ on: false })
    await room.go(at(16, 13, 4))
    room.change({ on: true })
    await room.go(at(16, 13, 57))
    await room.go(at(16, 14, 1))
    expect(room.chime.play).toHaveBeenCalledTimes(1)
  })

  it('doesn’t start with a light that a phone switches on, but with tonight’s story time', async () => {
    const room = withSound(at(16, 15))
    room.change({ on: true })
    await room.go(at(16, 16))
    expect(room.ambient.selectSound).not.toHaveBeenCalled()
    await room.go(at(16, 19, 11))
    expect(room.ambient.selectSound).toHaveBeenCalledTimes(1)
  })

  it('stops at the end of the night, with no chime, if the light was switched off during the sunrise', async () => {
    const room = withSound(at(17, 6, 0))
    room.isPlaying.value = true
    await room.go(at(17, 6, 40))
    room.change({ on: false })
    await room.go(at(17, 6, 50))
    expect(room.isPlaying.value).toBe(true)
    await room.go(at(17, 7, 1))
    expect(room.isPlaying.value).toBe(false)
    expect(room.chime.play).not.toHaveBeenCalled()
  })

  it('ends with a night that was started at the iPad, also without a plan', async () => {
    const room = withSound(at(16, 20), { autoSchedule: false })
    room.runtime.startNow()
    await nextTick()
    expect(room.isPlaying.value).toBe(true)
    room.change({ on: false })
    await room.go(at(17, 5))
    expect(room.isPlaying.value).toBe(true)
    expect(room.runtime.isArmed.value).toBe(false)
    expect(room.light.keepsAwake.value).toBe(true)
    await room.go(at(17, 6, 40))
    await room.go(at(17, 7, 5))
    expect(room.isPlaying.value).toBe(false)
  })
})
