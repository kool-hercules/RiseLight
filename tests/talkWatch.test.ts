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
const watched = (from: Partial<{ arrives: boolean; peak: number; covered: boolean; speaker: SoundReceived['speaker'] }> = {}) => {
  const state = ref<MonitorConnectionState>('connected')
  const sound = { arrives: true, peak: LIVE, covered: false, speaker: undefined as SoundReceived['speaker'], ...from }
  let bytes = 0
  let room!: ReturnType<typeof useRoomWatch>
  mount(defineComponent({ setup() {
    room = useRoomWatch({ state, soundReceived: async () => ({ bytes: sound.arrives ? bytes += 100 : bytes, peak: sound.peak, speaker: sound.speaker, ...(sound.covered && { covered: true }) }) })
    return () => null
  } }))
  const talk = async (seconds: number, peak = HISS) => {
    const before = sound.peak
    Object.assign(sound, { covered: true, peak })
    await pass(seconds)
    Object.assign(sound, { covered: false, peak: before })
  }
  /** Seconds from now until it would ring. */
  const rings = async () => {
    for (let second = 0; second < 600; second++) {
      if (room.goneSince.value !== null && Date.now() - room.goneSince.value >= RING_AFTER_MS) return second
      await pass(1)
    }
    return Infinity
  }
  return { state, sound, room, talk, rings }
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
      await talk(1, peak)
      expect(room.lostSince.value?.getTime()).toBe(since)
      expect(room.microphone.value).toBe('dead')
      expect(room.arriving.value).toBe(false)
    }
    expect(Math.abs(15 + await rings() - without)).toBeLessThanOrEqual(1)
  })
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
  const { room, talk } = watched({ covered: true, peak: HISS })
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
    expect(cover.look('ready', 0)).toEqual({ talks: false, covered: false })
    expect(cover.look('busy', 1_000)).toEqual({ talks: true, covered: true })
    expect(cover.look('pause', 2_000)).toEqual({ talks: false, covered: true })
    expect(cover.look(null, 2_600)).toEqual({ talks: false, covered: false })
  })
  it('isn’t believed for ever', () => {
    const cover = createTalkCover()
    for (let at = 0; at < 70_000; at += 1_000) expect(cover.look('busy', at).covered).toBe(true)
    expect(cover.look('busy', 75_000)).toEqual({ talks: false, covered: false })
    cover.look('ready', 76_000)
    expect(cover.look('busy', 77_000).covered).toBe(true)
  })
})
