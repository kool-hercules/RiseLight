// @vitest-environment happy-dom
import { enableAutoUnmount, mount } from '@vue/test-utils'
import { defineComponent, ref } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useRoomWatch } from '../composables/useRoomWatch'
import type { MonitorConnectionState } from '../types/monitor'
import { RING_AFTER_MS, type SoundReceived } from '../utils/soundEvidence'
import { createTalkCover } from '../utils/talk/talkCover'

// What a phone makes of a room while somebody talks to it: what arrives then is
// the iPad's hiss or silence, and proves nothing about the room.

enableAutoUnmount(afterEach)
beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })
const pass = (seconds: number) => vi.advanceTimersByTimeAsync(seconds * 1_000)

const LIVE = 0.1
const HISS = 4e-4
const watched = (from: Partial<{ arrives: boolean; peak: number; covered: SoundReceived['covered']; speaker: SoundReceived['speaker'] }> = {}) => {
  const state = ref<MonitorConnectionState>('connected')
  const sound = { arrives: true, peak: LIVE, covered: undefined as SoundReceived['covered'], speaker: undefined as SoundReceived['speaker'], ...from }
  let bytes = 0
  let room!: ReturnType<typeof useRoomWatch>
  mount(defineComponent({ setup() {
    room = useRoomWatch({ state, soundReceived: async () => ({ bytes: sound.arrives ? bytes += 100 : bytes, peak: sound.peak, speaker: sound.speaker, covered: sound.covered }) })
    return () => null
  } }))
  const talk = async (seconds: number, peak = HISS, covered: SoundReceived['covered'] = 'alive') => {
    const before = sound.peak
    Object.assign(sound, { covered, peak })
    await pass(seconds)
    Object.assign(sound, { covered: undefined, peak: before })
  }
  /** From now on: seconds after `from` (Date.now()) until it is told as lost, and until it would ring. */
  const alarms = async (from: number, seconds: number) => {
    const at = { warned: null as number | null, rang: null as number | null }
    for (let second = 0; second < seconds; second++) {
      await pass(1)
      const now = Math.round((Date.now() - from) / 1_000)
      if (room.lostSince.value !== null) at.warned ??= now
      if (room.goneSince.value !== null && Date.now() - room.goneSince.value >= RING_AFTER_MS) at.rang ??= now
    }
    return at
  }
  /** Seconds from now until it would ring. */
  const rings = async () => {
    for (let second = 0; second < 600; second++) {
      if (room.goneSince.value !== null && Date.now() - room.goneSince.value >= RING_AFTER_MS) return second
      await pass(1)
    }
    return Infinity
  }
  return { state, sound, room, talk, rings, alarms }
}

describe('a room whose microphone is dead', () => {
  const died = async () => {
    const made = watched()
    await pass(20)
    made.sound.peak = 0
    await pass(60)
    expect(made.room.lostSince.value).not.toBeNull()
    return made
  }
  it.each([['the hiss', HISS], ['silence', 0]])('stays lost while somebody talks to it, and rings no later, when %s is sent', async (_what, peak) => {
    const plain = await died()
    const without = await plain.rings()
    const { room, talk, rings } = await died()
    const since = room.lostSince.value!.getTime()
    for (let second = 0; second < 15; second++) {
      await talk(1, peak, 'unknown')
      expect(room.lostSince.value?.getTime()).toBe(since)
      expect(room.microphone.value).toBe('dead')
      expect(room.arriving.value).toBe(false)
    }
    expect(Math.abs(15 + await rings() - without)).toBeLessThanOrEqual(1)
  })
})

describe('a microphone that dies at 100 seconds', () => {
  /** `talks`: from and until when somebody does. The iPad knows two seconds later that its microphone is dead. */
  const dies = async (talks: [number, number][]) => {
    const { sound, room, alarms } = watched()
    const from = Date.now()
    const at = { warned: null as number | null, rang: null as number | null }
    for (let second = 0; second < 300; second++) {
      const talked = talks.some(([start, end]) => second >= start && second < end)
      Object.assign(sound, { covered: !talked ? undefined : second < 102 ? 'alive' : 'unknown', peak: talked ? HISS : second < 100 ? LIVE : 0 })
      const found = await alarms(from, 1)
      at.warned ??= found.warned
      at.rang ??= found.rang
    }
    expect(room.microphone.value).toBe('dead')
    return at
  }
  it.each([
    ['a talk of a minute from 103 on', [[103, 163]]],
    ['a talk of a minute from 99 on', [[99, 159]]],
    ['one short talk after another', Array.from({ length: 12 }, (_, index) => [95 + index * 23, 115 + index * 23])]
  ] as [string, [number, number][]][])('is told no later for %s', async (_what, talks) => {
    const without = await dies([])
    const at = await dies(talks)
    for (const which of ['warned', 'rang'] as const) {
      expect(without[which]).not.toBeNull()
      expect(at[which]! - without[which]!).toBeLessThanOrEqual(4)
      expect(at[which]! - without[which]!).toBeGreaterThanOrEqual(-1)
    }
  })
})

it.each([['a dropout', 4], ['a move to the other path', 8]])('isn’t lost for %s during a long talk', async (_what, seconds) => {
  const { sound, room, talk } = watched()
  await pass(20)
  await talk(5)
  sound.arrives = false
  await talk(seconds)
  sound.arrives = true
  for (let second = 0; second < 50; second++) {
    await talk(1)
    expect(room.lostSince.value).toBeNull()
  }
  expect([room.arriving.value, room.quietFor.value]).toEqual([true, null])
  await pass(2)
  expect([room.lostSince.value, room.arriving.value]).toEqual([null, true])
})

it('counts a room that the iPad says nothing of as one that gives nothing, hiss or not', async () => {
  const { room, talk } = watched()
  await pass(20)
  await talk(28, HISS, 'unknown')
  expect(room.lostSince.value).toBeNull()
  expect(room.microphone.value).toBe('dead')
  await talk(6, HISS, 'unknown')
  expect(room.lostSince.value).not.toBeNull()
})

it('isn’t taken for dead because the iPad needed a moment to hear its microphone', async () => {
  const { room, talk } = watched()
  await pass(20)
  for (let second = 0; second < 2; second++) {
    await talk(1, 0, 'unknown')
    // Nor is that moment told: the button would move under the finger.
    expect([room.arriving.value, room.quietFor.value, room.microphone.value]).toEqual([true, null, 'live'])
  }
  await talk(50)
  expect([room.lostSince.value, room.microphone.value, room.arriving.value]).toEqual([null, 'live', true])
})

it('stays lost though its connection comes back while somebody talks, until the room itself is heard', async () => {
  const { sound, room, talk } = watched()
  await pass(20)
  sound.arrives = false
  await pass(40)
  sound.arrives = true
  await talk(20)
  expect(room.lostSince.value).not.toBeNull()
  expect(room.arriving.value).toBe(false)
  await pass(2)
  expect(room.lostSince.value).toBeNull()
  expect(room.arriving.value).toBe(true)
})

it.each([['the hiss', HISS], ['silence', 0]])('is neither lost nor proven while it was heard until somebody talked, and %s is sent', async (_what, peak) => {
  const { room, talk } = watched()
  await pass(20)
  for (let second = 0; second < 60; second++) {
    await talk(1, peak)
    expect([room.lostSince.value, room.quietFor.value, room.goneSince.value, room.microphone.value, room.arriving.value]).toEqual([null, null, null, 'live', true])
  }
  await pass(5)
  expect([room.lostSince.value, room.wasQuietFor.value, room.arriving.value]).toEqual([null, null, true])
})

it('is missed from when nothing arrives any more, also while somebody talks', async () => {
  const { sound, room, talk } = watched()
  await pass(20)
  await talk(10)
  sound.arrives = false
  await talk(28)
  expect(room.quietFor.value).toBeGreaterThan(20)
  expect(room.lostSince.value).toBeNull()
  await talk(6)
  expect(room.lostSince.value).not.toBeNull()
})

it('doesn’t count the talk towards a loss that begins after it', async () => {
  const { sound, room, talk } = watched()
  await pass(20)
  await talk(50)
  sound.peak = 0
  await pass(20)
  expect(room.lostSince.value).toBeNull()
  await pass(14)
  expect(room.lostSince.value).not.toBeNull()
})

it('doesn’t call a room lost that is opened while somebody talks to it, nor known to work', async () => {
  const { room, talk } = watched({ covered: 'alive', peak: HISS })
  await talk(50)
  expect([room.lostSince.value, room.microphone.value, room.everReal.value]).toEqual([null, 'unknown', false])
})

it('keeps the clock of a room this phone plays nothing of', async () => {
  const silentHere = { plays: false, silent: true, loud: true, zeros: true }
  const times: number[] = []
  for (const talks of [false, true]) {
    const { sound, room, talk, rings } = watched()
    await pass(20)
    sound.speaker = silentHere
    await pass(40)
    expect(room.silentHere.value).toBe(true)
    if (talks) await talk(20)
    else await pass(20)
    expect(room.silentHere.value).toBe(true)
    times.push(await rings())
  }
  expect(Math.abs(times[0]! - times[1]!)).toBeLessThanOrEqual(1)
})

describe('whether somebody talks', () => {
  it('lasts a moment longer for what is still on its way', () => {
    const cover = createTalkCover()
    expect(cover.look('ready', 0)).toEqual({ talks: false, covered: false, alive: false })
    expect(cover.look('busy', 1_000)).toEqual({ talks: true, covered: true, alive: false })
    expect(cover.look('busy-alive', 2_000)).toEqual({ talks: true, covered: true, alive: true })
    expect(cover.look('pause', 3_000)).toEqual({ talks: false, covered: true, alive: true })
    expect(cover.look(null, 3_600)).toEqual({ talks: false, covered: false, alive: false })
  })
  it('isn’t believed for ever', () => {
    const cover = createTalkCover()
    for (let at = 0; at < 70_000; at += 1_000) expect(cover.look('busy-alive', at).alive).toBe(true)
    // What arrives may still be something else, so it doesn't pass for the room either.
    expect(cover.look('busy-alive', 75_000)).toEqual({ talks: false, covered: true, alive: false })
    cover.look('ready', 76_000)
    expect(cover.look('busy-alive', 77_000).alive).toBe(true)
  })
})
