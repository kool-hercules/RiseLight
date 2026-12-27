// @vitest-environment happy-dom
import { enableAutoUnmount, mount } from '@vue/test-utils'
import { defineComponent, reactive, ref, toRef } from 'vue'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Nursery } from '../types/monitor'

const nurseries = vi.hoisted(() => ({ list: { value: null as unknown }, stale: { value: false }, refresh: vi.fn(async () => undefined) }))
vi.mock('../composables/useNurseries', () => ({ useNurseries: () => nurseries }))
vi.mock('../composables/useMonitorCredential', () => ({ useMonitorCredential: () => ({ credential: ref({ deviceId: 'd' }) }) }))
import { useNoPictureReason } from '../composables/useNoPictureReason'

enableAutoUnmount(afterEach)
beforeEach(() => { vi.useFakeTimers(); vi.clearAllMocks() })
afterEach(() => { vi.useRealTimers() })

const open = (nursery: Partial<Nursery>) => {
  const list = ref({ nurseries: [{ id: 'maya', displayName: 'Maya', online: true, capture: 'ready', ...nursery }] })
  nurseries.list = list
  const room = reactive({ state: 'connected', videoAvailable: false, nurseryUnavailable: false, nurseryId: 'maya', nurseryName: 'Maya', nurseryCapture: null })
  let reason!: ReturnType<typeof useNoPictureReason>
  mount(defineComponent({
    setup() {
      reason = useNoPictureReason(Object.fromEntries(Object.keys(room).map(key => [key, toRef(room, key as never)])) as never)
      return () => null
    }
  }))
  return { room, list, title: () => reason.value?.title ?? null }
}

it('says that a called iPad is not answering, looks where it is, and goes by that', async () => {
  const { title, list } = open({ asleep: true })
  await vi.advanceTimersByTimeAsync(9_000)
  expect(title()).toBeNull()
  await vi.advanceTimersByTimeAsync(1_000)
  expect(title()).toBe("Maya isn't answering")
  expect(nurseries.refresh).toHaveBeenCalledTimes(1)
  list.value = { nurseries: [{ id: 'maya', displayName: 'Maya', online: false, capture: null as never }] }
  expect(title()).toBe('Maya is off')
})

it('says the same about one on its way', async () => {
  const { title } = open({ returning: true, capture: null })
  await vi.advanceTimersByTimeAsync(10_000)
  expect(title()).toBe("Maya isn't answering")
})

it('says nothing about it once there is a picture', async () => {
  const { title, room } = open({ asleep: true })
  await vi.advanceTimersByTimeAsync(3_000)
  room.videoAvailable = true
  await vi.advanceTimersByTimeAsync(60_000)
  expect(title()).toBeNull()
  expect(nurseries.refresh).not.toHaveBeenCalled()
})

it('says what it always said about one that never left LiveKit, without another look', async () => {
  // `arriving` is what our server says of any iPad that has just joined LiveKit, with every switch off.
  const { title } = open({ arriving: true, capture: null } as Partial<Nursery>)
  await vi.advanceTimersByTimeAsync(10_000)
  expect(title()).toBe("Maya hasn't started its camera")
  expect(nurseries.refresh).not.toHaveBeenCalled()
})
