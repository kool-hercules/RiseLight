// @vitest-environment happy-dom
import { enableAutoUnmount, mount } from '@vue/test-utils'
import { defineComponent, ref } from 'vue'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useRoomWatch } from '../composables/useRoomWatch'
import type { MonitorConnectionState } from '../types/monitor'

// A loss shows from its first moment, and is still told once it is over.

enableAutoUnmount(afterEach)
beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms)

const watched = () => {
  const state = ref<MonitorConnectionState>('connected')
  const sound = { on: true, bytes: 0 }
  let room!: ReturnType<typeof useRoomWatch>
  mount(defineComponent({ setup() {
    room = useRoomWatch({ state, soundReceived: async () => ({ bytes: sound.on ? sound.bytes += 100 : sound.bytes, peak: 0.1 }) })
    return () => null
  } }))
  return { state, sound, room }
}

it('says nothing before the first sound, or while it arrives', async () => {
  const { state, sound, room } = watched()
  sound.on = false
  state.value = 'reconnecting'
  await pass(10_000)
  expect(room.quietFor.value).toBeNull()
  state.value = 'connected'
  sound.on = true
  await pass(60_000)
  expect(room.quietFor.value).toBeNull()
  expect(room.wasQuietFor.value).toBeNull()
})

it('counts from the moment the connection says so, and tells for a while how long it was', async () => {
  const { state, sound, room } = watched()
  await pass(5_000)
  sound.on = false
  state.value = 'switching'
  expect(room.quietFor.value).toBe(0)
  await pass(11_000)
  expect(room.quietFor.value).toBeGreaterThanOrEqual(10)
  expect(room.lostSince.value).toBeNull()
  state.value = 'connected'
  expect(room.quietFor.value).not.toBeNull()
  sound.on = true
  await pass(2_000)
  expect(room.quietFor.value).toBeNull()
  expect(room.wasQuietFor.value).toBeGreaterThanOrEqual(10)
  await pass(25_000)
  expect(room.wasQuietFor.value).toBeNull()
})

it('shows a stream that went silent while still connected', async () => {
  const { sound, room } = watched()
  await pass(5_000)
  sound.on = false
  await pass(4_500)
  expect(room.quietFor.value).toBeGreaterThanOrEqual(1)
})

it('keeps each gap with its times, and tells a stopped page from lost sound', async () => {
  const { sound, room } = watched()
  await pass(5_000)
  expect(room.gap.value).toBeNull()
  sound.on = false
  await pass(12_000)
  const { from } = room.gap.value!
  expect(room.gap.value).toEqual({ kind: 'lost', from, until: null })
  sound.on = true
  await pass(1_500)
  expect(room.gap.value).toMatchObject({ kind: 'lost', from })
  expect(room.gap.value!.until! - from).toBeGreaterThanOrEqual(10_000)

  await pass(30_000)
  const before = Date.now()
  vi.setSystemTime(before + 3_600_000)
  await pass(1_500)
  expect(room.gap.value!.kind).toBe('unchecked')
  expect(room.gap.value!.until! - room.gap.value!.from).toBeGreaterThanOrEqual(3_600_000)
})
