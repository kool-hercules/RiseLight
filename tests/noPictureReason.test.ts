// @vitest-environment happy-dom
import { enableAutoUnmount, mount } from '@vue/test-utils'
import { defineComponent, reactive, ref, toRef } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Nursery } from '../types/monitor'

const nurseries = vi.hoisted(() => ({ list: { value: null as unknown }, stale: { value: false }, refresh: vi.fn(async () => undefined) }))
vi.mock('../composables/useNurseries', () => ({ useNurseries: () => nurseries }))
vi.mock('../composables/useMonitorCredential', () => ({ useMonitorCredential: () => ({ credential: ref({ deviceId: 'd' }) }) }))
const getMediaToken = vi.hoisted(() => vi.fn())
vi.mock('../utils/monitorApi', () => ({ getMediaToken }))
import { useNoPictureReason } from '../composables/useNoPictureReason'

enableAutoUnmount(afterEach)
const visible = (value: boolean) => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: value ? 'visible' : 'hidden' })
  document.dispatchEvent(new Event('visibilitychange'))
}
beforeEach(() => { vi.useFakeTimers(); vi.clearAllMocks(); getMediaToken.mockResolvedValue({}) })
afterEach(() => { visible(true); vi.useRealTimers() })

const open = (nursery: Partial<Nursery>) => {
  const list = ref({ nurseries: [{ id: 'maya', displayName: 'Maya', online: true, capture: 'ready', ...nursery }] })
  nurseries.list = list
  const room = reactive({ state: 'connected', videoAvailable: false, nurseryUnavailable: false, nurseryId: 'maya', nurseryName: 'Maya', nurseryCapture: null })
  let reason!: ReturnType<typeof useNoPictureReason>
  const wrapper = mount(defineComponent({
    setup() {
      reason = useNoPictureReason(Object.fromEntries(Object.keys(room).map(key => [key, toRef(room, key as never)])) as never, { arriving: ref(false), lost: ref(false) })
      return () => null
    }
  }))
  return { wrapper, room, list, title: () => reason.value?.title ?? null, reconnects: () => reason.value?.reconnect ?? null }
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
  await vi.advanceTimersByTimeAsync(60 * 60_000)
  expect(nurseries.refresh).not.toHaveBeenCalled()
  expect(getMediaToken).not.toHaveBeenCalled()
})

describe('calling the iPad again', () => {
  const pass = (seconds: number) => vi.advanceTimersByTimeAsync(seconds * 1000)
  const calls = () => getMediaToken.mock.calls.length

  it('waits longer each time, up to 5 minutes: 15 calls in the first hour, then 12', async () => {
    open({ asleep: true })
    await pass(9)
    expect(calls()).toBe(0)
    const at: number[] = []
    for (let second = 10; second <= 1_300; second++) {
      const before = calls()
      await pass(1)
      if (calls() > before) at.push(second)
    }
    expect(at).toEqual([10, 30, 70, 150, 310, 610, 910, 1_210])
    expect(getMediaToken).toHaveBeenLastCalledWith({ deviceId: 'd' }, 'video', 'maya')
    await pass(3_600 - 1_310)
    expect(calls()).toBe(15)
    await pass(3_600)
    expect(calls()).toBe(27)
    // The list is looked at once more, as before.
    expect(nurseries.refresh).toHaveBeenCalledTimes(1)
  })

  it('goes on after a call that fails, and does not wait for one that is never answered', async () => {
    getMediaToken.mockRejectedValueOnce(new Error('offline')).mockReturnValueOnce(new Promise(() => undefined))
    open({ asleep: true })
    await pass(70)
    expect(calls()).toBe(3)
  })

  it('makes none when the iPad comes in time, and no more once it is there', async () => {
    const { room } = open({ asleep: true })
    await pass(5)
    room.videoAvailable = true
    await pass(600)
    expect(calls()).toBe(0)
    room.videoAvailable = false
    await pass(10)
    expect(calls()).toBe(1)
    room.videoAvailable = true
    await pass(600)
    expect(calls()).toBe(1)
  })

  it.each<[string, (view: ReturnType<typeof open>) => void]>([
    ['is off', ({ list }) => { list.value = { nurseries: [{ id: 'maya', displayName: 'Maya', online: false, capture: null as never }] } }],
    ['is in LiveKit', ({ list }) => { list.value = { nurseries: [{ id: 'maya', displayName: 'Maya', online: true, capture: 'ask' as never }] } }],
    ['was removed', ({ room }) => { room.nurseryUnavailable = true }],
    ['is lost with the phone itself offline', ({ room }) => { room.state = 'reconnecting' }],
    ['is no longer on screen', ({ wrapper }) => { wrapper.unmount() }]
  ])('stops when the iPad %s', async (_what, change) => {
    const view = open({ asleep: true })
    await pass(10)
    change(view)
    await pass(3_600)
    expect(calls()).toBe(1)
  })

  it('makes none from a hidden page, and none too early on coming back', async () => {
    open({ asleep: true })
    await pass(10)
    visible(false)
    await pass(5)
    visible(true)
    await pass(0)
    expect(calls()).toBe(1)
    visible(false)
    await pass(3_600)
    expect(calls()).toBe(1)
    visible(true)
    await pass(0)
    expect(calls()).toBe(2)
  })

  it('keeps its pace when the list comes and goes, and starts over for another room', async () => {
    const { list, room } = open({ asleep: true })
    await pass(10)
    const nurseriesNow = list.value
    for (let flap = 0; flap < 5; flap++) {
      list.value = { nurseries: [] }
      await pass(1)
      list.value = nurseriesNow
      await pass(1)
    }
    expect(calls()).toBe(1)
    list.value = { nurseries: [...nurseriesNow.nurseries, { ...nurseriesNow.nurseries[0], id: 'leo' }] }
    room.nurseryId = 'leo'
    await pass(9)
    expect(calls()).toBe(1)
    await pass(1)
    expect(getMediaToken).toHaveBeenLastCalledWith({ deviceId: 'd' }, 'video', 'leo')
  })

  it('keeps its pace when this phone reconnects again and again', async () => {
    const { room } = open({ asleep: true })
    // Every 15 s: long enough for the 10 s wait to pass each time.
    for (let second = 0; second < 3_600; second += 15) {
      room.state = 'reconnecting'
      await pass(1)
      room.state = 'connected'
      await pass(14)
    }
    expect(calls()).toBeGreaterThan(10)
    expect(calls()).toBeLessThanOrEqual(15)
  })

  it('goes on in time when the clock of the phone is set back', async () => {
    open({ asleep: true })
    await pass(10)
    vi.setSystemTime(Date.now() - 24 * 60 * 60_000)
    await pass(20)
    expect(calls()).toBe(2)
    await pass(40)
    expect(calls()).toBe(3)
  })

  it('calls at once after the phone slept, also where its steady clock stood still', async () => {
    open({ asleep: true })
    await pass(310)
    expect(calls()).toBe(5)
    visible(false)
    vi.setSystemTime(Date.now() + 60 * 60_000)
    visible(true)
    await pass(0)
    expect(calls()).toBe(6)
  })
})

it('offers to reconnect only an iPad that is known to be off', async () => {
  const { reconnects, title, list } = open({ online: false, lastSeenAt: null })
  expect(reconnects()).toBe('maya')
  list.value = { nurseries: [{ id: 'maya', displayName: 'Maya', online: null as never, capture: null as never }] }
  expect(reconnects()).toBeNull()
  list.value = { nurseries: [{ id: 'maya', displayName: 'Maya', online: true, capture: 'ready' }] }
  await vi.advanceTimersByTimeAsync(10_000)
  expect(title()).toBe("Maya hasn't started its camera")
  expect(reconnects()).toBeNull()
})
