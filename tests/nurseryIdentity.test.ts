// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from 'vitest'
import { ref } from 'vue'

const credential = ref<unknown>({ role: 'monitor', monitorId: 'room', deviceId: 'd' })
vi.mock('../composables/useMonitorCredential', () => ({ useMonitorCredential: () => ({ credential }) }))
const api = vi.hoisted(() => ({ renameNursery: vi.fn() }))
vi.mock('../utils/monitorApi', async original => ({ ...await original<typeof import('../utils/monitorApi')>(), ...api }))

import { NURSERY_NAME_TAKEN } from '../types/monitor'
import { MonitorApiError } from '../utils/monitorApi'

const fresh = async () => {
  vi.resetModules()
  return (await import('../composables/useNurseryIdentity')).useNurseryIdentity()
}
beforeEach(() => {
  localStorage.clear()
  api.renameNursery.mockReset().mockImplementation(async (_id, displayName) => ({ nursery: { id: 'room', displayName } }))
})

it('gives a nursery still called "Nursery" its own name once, without pairing again', async () => {
  const identity = await fresh()
  identity.heard({ id: 'room', displayName: 'Nursery' })
  await vi.waitFor(() => expect(identity.name.value).toMatch(/^\w+ nursery$/))
  // Somebody then really wants "Nursery".
  await identity.rename('Nursery')
  identity.heard({ id: 'room', displayName: 'Nursery' })
  expect(api.renameNursery).toHaveBeenCalledTimes(2)
  expect(identity.name.value).toBe('Nursery')
  // The name is there before any connection next time.
  expect((await fresh()).name.value).toBe('Nursery')
})

it('leaves a name somebody chose alone', async () => {
  const identity = await fresh()
  identity.heard({ id: 'room', displayName: 'Leo' })
  expect(api.renameNursery).not.toHaveBeenCalled()
  expect(identity.name.value).toBe('Leo')
})

it('tries another name when the family already has the first', async () => {
  const { MonitorApiError: Fresh } = await import('../utils/monitorApi')
  api.renameNursery.mockRejectedValueOnce(new (Fresh ?? MonitorApiError)(409, NURSERY_NAME_TAKEN))
  const identity = await fresh()
  identity.heard({ id: 'room', displayName: 'Nursery' })
  await vi.waitFor(() => expect(identity.name.value).toMatch(/^\w+ nursery$/))
  expect(api.renameNursery).toHaveBeenCalledTimes(2)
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
