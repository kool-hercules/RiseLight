// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from 'vitest'
import { ref } from 'vue'

const credential = ref<unknown>({ role: 'monitor', monitorId: 'room', deviceId: 'd' })
vi.mock('../composables/useMonitorCredential', () => ({ useMonitorCredential: () => ({ credential }) }))
const api = vi.hoisted(() => ({ renameNursery: vi.fn(), nameNursery: vi.fn() }))
vi.mock('../utils/monitorApi', async original => ({ ...await original<typeof import('../utils/monitorApi')>(), ...api }))

import { NURSERY_NAME_TAKEN } from '../types/monitor'
import { MonitorApiError } from '../utils/monitorApi'

const fresh = async () => {
  vi.resetModules()
  return (await import('../composables/useNurseryIdentity')).useNurseryIdentity()
}
beforeEach(() => {
  localStorage.clear()
  api.nameNursery.mockReset().mockImplementation(async (_id, displayName) => ({ nursery: { id: 'room', displayName } }))
  api.renameNursery.mockReset().mockImplementation(async (_id, displayName) => ({ nursery: { id: 'room', displayName } }))
})

it('gives a nursery still called "Nursery" its own name once, without pairing again', async () => {
  const identity = await fresh()
  identity.heard({ id: 'room', displayName: 'Nursery' })
  await vi.waitFor(() => expect(identity.name.value).toMatch(/^\w+ nursery$/))
  // Somebody then really wants "Nursery".
  await identity.rename('Nursery')
  identity.heard({ id: 'room', displayName: 'Nursery' })
  expect(api.nameNursery).toHaveBeenCalledTimes(1)
  expect(identity.name.value).toBe('Nursery')
  // The name is there before any connection next time.
  expect((await fresh()).name.value).toBe('Nursery')
})

it('leaves a name somebody chose alone', async () => {
  const identity = await fresh()
  identity.heard({ id: 'room', displayName: 'Leo' })
  expect(api.nameNursery).not.toHaveBeenCalled()
  expect(identity.name.value).toBe('Leo')
})

it('never renames a room it was moved into, and keeps the name the server says was chosen', async () => {
  const moved = await fresh()
  moved.heard({ id: 'room', displayName: 'Nursery' }, true)
  expect(api.nameNursery).not.toHaveBeenCalled()

  localStorage.clear()
  api.nameNursery.mockResolvedValueOnce({ nursery: { id: 'room', displayName: 'Nursery' } })
  const chosen = await fresh()
  chosen.heard({ id: 'room', displayName: 'Nursery' })
  await vi.waitFor(() => expect(api.nameNursery).toHaveBeenCalledTimes(1))
  await new Promise(resolve => setTimeout(resolve))
  chosen.heard({ id: 'room', displayName: 'Nursery' })
  expect(api.nameNursery).toHaveBeenCalledTimes(1)
  expect(chosen.name.value).toBe('Nursery')
})

it('remembers across reloads that it is not set up while a reconnect is unfinished', async () => {
  const identity = await fresh()
  expect(identity.unfinished.value).toBe(false)
  identity.setUnfinished(true)
  const reloaded = await fresh()
  expect(reloaded.unfinished.value).toBe(true)
  reloaded.setUnfinished(false)
  expect((await fresh()).unfinished.value).toBe(false)
})

it('tries another name when the family already has the first', async () => {
  const { MonitorApiError: Fresh } = await import('../utils/monitorApi')
  api.nameNursery.mockRejectedValueOnce(new (Fresh ?? MonitorApiError)(409, NURSERY_NAME_TAKEN))
  const identity = await fresh()
  identity.heard({ id: 'room', displayName: 'Nursery' })
  await vi.waitFor(() => expect(identity.name.value).toMatch(/^\w+ nursery$/))
  expect(api.nameNursery).toHaveBeenCalledTimes(2)
})

it('shows its name large for a moment when asked', async () => {
  vi.useFakeTimers()
  const identity = await fresh()
  identity.announced({ displayName: 'Leo', identify: 'x' })
  expect(identity.identifying.value).toBe(true)
  vi.advanceTimersByTime(10_000)
  expect(identity.identifying.value).toBe(false)
  vi.useRealTimers()
})
