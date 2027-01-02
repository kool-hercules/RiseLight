// @vitest-environment happy-dom
import { mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, nextTick } from 'vue'
import type { Settings } from '../types'
import { MemoryStorage } from './helpers/memoryStorage'

// The nursery's sound, changed from a phone, with the real plan, the real rules
// of the routine and the real sound choice. Only the player is made up.

const player = vi.hoisted(() => {
  let current: string | null = null
  return {
    blocked: false,
    volumes: [] as number[],
    /** The volume each sound began at. */
    began: [] as [string, number][],
    play: vi.fn(async (id: string, _fade?: number, to?: number) => {
      if (player.blocked) return false
      if (to !== undefined) player.volumes.push(to * 100)
      current = id
      player.began.push([id, player.volumes.at(-1)!])
      return true
    }),
    isPlaying: () => current !== null,
    currentId: () => current,
    stop: vi.fn(async () => { current = null }),
    fadeOutAndStop: vi.fn(async (_seconds: number) => { current = null }),
    resume: vi.fn(async () => true),
    onStateChange: vi.fn(),
    setVolume: vi.fn((volume: number) => { player.volumes.push(Math.round(volume * 1000) / 10) }),
    prime: vi.fn(async () => !player.blocked),
    forget: () => { current = null }
  }
})
vi.mock('../utils/ambient', async original => ({ ...await original<typeof import('../utils/ambient')>(), createAmbientPlayer: () => player }))

// A Friday. Story time 19:10, bedtime 19:30, sunrise 06:30, okay 07:00, idle 08:00.
const at = (day: number, hours: number, minutes = 0) => new Date(2026, 9, day, hours, minutes)
let pages: VueWrapper[] = []
const settle = async () => { await vi.advanceTimersByTimeAsync(0); await nextTick(); await vi.advanceTimersByTimeAsync(0) }

/** The nursery's page, loaded now. */
const load = async (time: Date, change: Partial<Settings> = {}, storage = new MemoryStorage()) => {
  vi.setSystemTime(time)
  vi.resetModules()
  player.forget()
  localStorage.setItem('nightlight-settings', JSON.stringify({ version: 3, settings: { ambientSound: 'rain', ambientVolume: 50, ...change } }))
  const { useSettings } = await import('../composables/useSettings')
  const { useAmbient } = await import('../composables/useAmbient')
  const { createNightLightRuntime } = await import('../composables/useNightLight')
  const { useRemoteLight } = await import('../composables/useRemoteLight')
  const { useRemoteSound } = await import('../composables/useRemoteSound')
  const { useRoutineAudio } = await import('../composables/useRoutineAudio')
  const { settings } = useSettings()
  const runtime = createNightLightRuntime(settings, { storage })
  runtime.restore()
  let made!: { ambient: ReturnType<typeof useAmbient>; light: ReturnType<typeof useRemoteLight>; sound: ReturnType<typeof useRemoteSound>; audio: ReturnType<typeof useRoutineAudio> }
  const page = mount(defineComponent({ setup: () => {
    const light = useRemoteLight(runtime, settings, storage)
    const ambient = useAmbient()
    const audio = useRoutineAudio({ currentState: light.soundState, settings, isArmed: runtime.isArmed, chime: { prime: async () => true, play: async () => true }, ambient })
    made = { light, ambient, audio, sound: useRemoteSound({ ambient, settings, currentTime: runtime.currentTime, override: light.soundOverride, decided: audio.phoneDecided }) }
    return () => null
  } }))
  pages.push(page)
  await settle()
  return {
    ...made, settings, storage, runtime, close: () => page.unmount(),
    now: () => made.sound.now(), change: async (set: unknown) => { const refused = await made.sound.change(set); await settle(); return refused },
    go: async (time: Date) => { vi.setSystemTime(time); runtime.refresh(); await settle() }
  }
}
const tap = async () => { document.dispatchEvent(new Event('pointerup')); await settle() }

beforeEach(() => {
  vi.useFakeTimers()
  window.localStorage.clear()
  vi.clearAllMocks()
  player.blocked = false
  player.volumes.length = 0
  player.began.length = 0
})
afterEach(() => {
  for (const page of pages.splice(0)) page.unmount()
  vi.useRealTimers()
})

describe('the sound, changed from a phone', () => {
  it('starts, changes and stops slowly, and saves none of it', async () => {
    const room = await load(at(16, 21))
    expect(room.now()).toMatchObject({ playing: 'rain', usual: 'rain', volume: 50, next: { at: at(17, 7).getTime(), what: 'stops' } })
    expect(await room.change({ play: 'ocean' })).toBeNull()
    expect(player.play).toHaveBeenLastCalledWith('ocean', 4, .5)
    expect(await room.change({ play: null })).toBeNull()
    expect(player.fadeOutAndStop).toHaveBeenLastCalledWith(4)
    expect(room.now()).toMatchObject({ playing: null, next: { at: at(17, 19, 10).getTime(), what: 'starts' } })
    expect(room.settings.value).toMatchObject({ ambientSound: 'rain', ambientVolume: 50 })
  })

  it('moves the volume a little at a time, and never by much', async () => {
    const room = await load(at(16, 21))
    for (const volume of [61, 39, 100, 0, -1, 50.5, '55']) expect(await room.change({ volume })).toBe('value')
    player.volumes.length = 0
    expect(await room.change({ volume: 60 })).toBeNull()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(player.volumes.at(-1)).toBe(55)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(player.volumes.at(-1)).toBe(60)
    expect(Math.max(...player.volumes.map((volume, at) => Math.abs(volume - (player.volumes[at - 1] ?? 50))))).toBeLessThanOrEqual(.51)
    expect(room.now().volume).toBe(60)
    expect(room.settings.value.ambientVolume).toBe(50)
  })

  it('refuses anything that isn’t a sound of its own', async () => {
    const room = await load(at(16, 21))
    for (const set of [{ play: 'siren' }, { play: 1 }, { play: 'rain', volume: 50 }, {}, null, { stop: true }]) expect(await room.change(set)).toBe('value')
    expect(player.play).toHaveBeenCalledTimes(1)
  })

  it('says while the volume is on its way', async () => {
    const room = await load(at(16, 22))
    expect(room.ambient.isGliding.value).toBe(false)
    await room.change({ volume: 60 })
    await vi.advanceTimersByTimeAsync(1_800)
    expect(room.ambient.isGliding.value).toBe(true)
    await vi.advanceTimersByTimeAsync(300)
    expect(room.ambient.isGliding.value).toBe(false)
  })

  it('gives way to the plan: silent until the next start, then the saved sound at the saved volume', async () => {
    const room = await load(at(16, 21))
    await room.change({ volume: 40 })
    await room.change({ play: null })
    await room.go(at(17, 3))
    expect(room.now().playing).toBeNull()
    await room.go(at(17, 7, 1))
    expect(room.now()).toMatchObject({ playing: null, volume: 50 })
    await room.go(at(17, 19, 11))
    expect(room.now()).toMatchObject({ playing: 'rain', volume: 50 })
  })

  it('stops in the morning what a phone started, and fades from a phone’s sound to the plan’s', async () => {
    const room = await load(at(16, 21))
    await room.change({ play: 'fan' })
    await room.go(at(17, 7, 1))
    expect(room.now().playing).toBeNull()
    await room.go(at(17, 15))
    await room.change({ play: 'fan' })
    expect(room.now()).toMatchObject({ playing: 'fan', next: { at: at(17, 19, 10).getTime(), what: 'starts' } })
    await room.go(at(17, 19, 11))
    expect(player.play).toHaveBeenLastCalledWith('rain', 4, .5)
    expect(room.now().playing).toBe('rain')
  })

  /** One step after the other, as a phone does. */
  const turnTo = async (room: Awaited<ReturnType<typeof load>>, volume: number) => {
    while (room.now().volume !== volume) {
      const at = room.now().volume
      expect(await room.change({ volume: at + Math.max(-10, Math.min(10, volume - at)) })).toBeNull()
    }
  }
  const loud = 90
  it.each<[string, Partial<Settings>, (room: Awaited<ReturnType<typeof load>>) => Promise<unknown>]>([
    ['a phone played it loud and stopped it', {}, async room => { await room.change({ play: 'fan' }); await turnTo(room, loud); await vi.advanceTimersByTimeAsync(20_000); await room.change({ play: null }) }],
    ['a phone stopped it while it still got louder', {}, async room => { await room.change({ play: 'fan' }); await turnTo(room, loud); await room.change({ play: null }) }],
    ['a phone turned it up in silence', {}, room => turnTo(room, 100)],
    ['the sleep timer ended it', { sleepTimerMinutes: 30 }, async room => { await room.change({ play: 'fan' }); await turnTo(room, loud); await vi.advanceTimersByTimeAsync(31 * 60_000) }],
    ['a phone still plays another one loud', {}, async room => { await room.change({ play: 'fan' }); await turnTo(room, loud); await vi.advanceTimersByTimeAsync(20_000) }],
    ['a phone stopped it just before', {}, async room => { await room.change({ play: 'fan' }); await turnTo(room, loud); await vi.advanceTimersByTimeAsync(20_000); await room.go(at(16, 19, 9)); await room.change({ play: null }) }]
  ])('the plan’s sound begins no louder than the saved volume when %s', async (_, change, before) => {
    const room = await load(at(16, 14), { ambientVolume: 30, ...change })
    await before(room)
    await room.go(at(16, 19, 10))
    expect(player.began.at(-1)).toEqual(['rain', 30])
    player.volumes.length = 0
    await vi.advanceTimersByTimeAsync(20_000)
    expect(Math.max(30, ...player.volumes)).toBe(30)
    expect(room.now()).toMatchObject({ playing: 'rain', volume: 30 })
  })

  it('has a volume that nobody hears there at once', async () => {
    const room = await load(at(16, 14), { ambientVolume: 50 })
    await room.change({ volume: 40 })
    expect(player.volumes.at(-1)).toBe(40)
  })

  it('hands a quieter phone’s sound over to the plan’s with a volume that rises slowly', async () => {
    const room = await load(at(16, 14), { ambientVolume: 50 })
    await room.change({ play: 'fan' })
    await turnTo(room, 20)
    await vi.advanceTimersByTimeAsync(20_000)
    await room.go(at(16, 19, 10))
    expect(player.began.at(-1)).toEqual(['rain', 20])
    player.volumes.length = 0
    await vi.advanceTimersByTimeAsync(3_000)
    expect(player.volumes.at(-1)).toBe(35)
    await vi.advanceTimersByTimeAsync(4_000)
    expect(player.volumes.at(-1)).toBe(50)
    expect(Math.max(...player.volumes.map((volume, at) => volume - (player.volumes[at - 1] ?? 20)))).toBeLessThanOrEqual(.51)
  })

  it('starts from the lower volume and rises slowly when the page is loaded again on the way', async () => {
    const reloaded = async (saved: number, before: (room: Awaited<ReturnType<typeof load>>) => Promise<unknown>) => {
      window.localStorage.clear()
      const room = await load(at(16, 21), { ambientVolume: saved })
      await before(room)
      room.close()
      vi.clearAllTimers()
      player.volumes.length = 0
      player.began.length = 0
      const again = await load(at(16, 21, 1), { ambientVolume: saved }, room.storage)
      return { again, began: player.began[0]! }
    }
    // A phone turned it up.
    const up = await reloaded(30, async room => { await turnTo(room, loud); await vi.advanceTimersByTimeAsync(1_000) })
    expect(up.began).toEqual(['rain', 30])
    expect(player.play).toHaveBeenLastCalledWith('rain', 4, .3)
    await vi.advanceTimersByTimeAsync(6_000)
    expect(player.volumes.at(-1)).toBeCloseTo(60, 0)
    await vi.advanceTimersByTimeAsync(7_000)
    expect(player.volumes.at(-1)).toBe(90)
    // It had got there.
    const arrived = await reloaded(30, async room => { await turnTo(room, loud); await vi.advanceTimersByTimeAsync(20_000) })
    expect(arrived.began).toEqual(['rain', 30])
    await vi.advanceTimersByTimeAsync(13_000)
    expect(player.volumes.at(-1)).toBe(90)
    // Down and up again, below the saved one.
    const back = await reloaded(90, async room => {
      await turnTo(room, 20)
      await vi.advanceTimersByTimeAsync(20_000)
      await turnTo(room, 90)
      await vi.advanceTimersByTimeAsync(3_000)
    })
    expect(back.began).toEqual(['rain', 20])
    // On its way down: there at once.
    const down = await reloaded(90, async room => { await turnTo(room, 20); await vi.advanceTimersByTimeAsync(1_000) })
    expect(down.began).toEqual(['rain', 20])
    // The plan had taken over, and was on its way up to the saved one.
    const plan = await reloaded(90, async room => {
      await room.change({ play: 'fan' })
      await turnTo(room, 30)
      await vi.advanceTimersByTimeAsync(20_000)
      await room.ambient.selectSound('rain')
      await vi.advanceTimersByTimeAsync(1_000)
    })
    expect(plan.began).toEqual(['rain', 30])
    await vi.advanceTimersByTimeAsync(13_000)
    expect(player.volumes.at(-1)).toBe(90)
  })

  it('still ends with the sleep timer', async () => {
    const room = await load(at(16, 21), { sleepTimerMinutes: 30 })
    await room.change({ play: 'fan' })
    expect(room.now().next).toEqual({ at: at(16, 21, 30).getTime(), what: 'stops' })
    await vi.advanceTimersByTimeAsync(30 * 60_000)
    expect(room.now().playing).toBeNull()
  })

  it('goes on after a reload: stopped stays stopped, and its own sound isn’t saved as the iPad’s', async () => {
    const first = await load(at(16, 21))
    await first.change({ play: null })
    first.close()
    const second = await load(at(17, 2), {}, first.storage)
    expect(second.now().playing).toBeNull()
    await second.change({ play: 'wind' })
    await second.change({ volume: 45 })
    second.close()
    const third = await load(at(17, 3), {}, first.storage)
    expect(third.now()).toMatchObject({ playing: 'wind', usual: 'rain', volume: 45 })
    third.close()
    expect((await load(at(17, 20), {}, first.storage)).now()).toMatchObject({ playing: 'rain', volume: 50 })
  })

  it('lets whoever is at the iPad take over at once', async () => {
    const room = await load(at(16, 21))
    await room.change({ volume: 40 })
    room.ambient.setVolume(70)
    expect(player.volumes.at(-1)).toBe(70)
    expect(room.now().volume).toBe(70)
    await room.change({ play: 'fan' })
    await room.ambient.selectSound('wind')
    expect(room.now()).toMatchObject({ playing: 'wind', usual: 'wind' })
    expect(room.ambient.fromPhone.value).toBeNull()
  })

  it('says that the iPad needs a tap, and plays nothing by surprise after it', async () => {
    player.blocked = true
    const room = await load(at(16, 21))
    expect(room.now().playing).toBeNull()
    expect(await room.change({ play: 'fan' })).toBe('tap')
    expect(room.now().playing).toBeNull()
    expect(room.audio.needsAudioUnlock.value).toBe(true)
    expect(await room.change({ play: null })).toBeNull()
    player.blocked = false
    await tap()
    expect(room.now().playing).toBeNull()
    expect(await room.change({ play: 'fan' })).toBeNull()
  })

  it('goes on when a phone switches the light off', async () => {
    const room = await load(at(16, 21))
    expect(room.light.part.change({ on: false })).toBeNull()
    await room.go(at(16, 22))
    expect(room.now()).toMatchObject({ playing: 'rain', next: { at: at(17, 7).getTime(), what: 'stops' } })
  })
})
