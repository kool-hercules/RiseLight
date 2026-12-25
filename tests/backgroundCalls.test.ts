// @vitest-environment happy-dom
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h, ref } from 'vue'
import type { DeviceCredential } from '../types/monitor'

// How often a page left open asks the server: the site's monthly calls are limited.

const api = vi.hoisted(() => ({ getNurseries: vi.fn(), getFamilyInvites: vi.fn(), createFamilyInvite: vi.fn(), getFamilyDevices: vi.fn() }))
const credential = ref<DeviceCredential | null>(null)
vi.mock('../utils/monitorApi', async original => ({ ...await original<typeof import('../utils/monitorApi')>(), ...api }))
vi.mock('../composables/useMonitorCredential', () => ({ useMonitorCredential: () => ({ credential, ready: ref(true), load: async () => undefined }) }))

import SettingsShell from '../components/settings/SettingsShell.vue'
import { useFamilyInvites, useFamilyInvitesPolling } from '../composables/useFamilyInvites'
import { useMonitorFamily } from '../composables/useMonitorFamily'
import { useNurseries, useNurseriesRefresh } from '../composables/useNurseries'
import { MonitorApiError } from '../utils/monitorApi'
import { presenceLabel } from '../utils/nurseryStatus'
import { createDefaultSettings } from '../utils/settings'

enableAutoUnmount(afterEach)
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const phone: DeviceCredential = { deviceId: 'd', secret: 's', role: 'viewer', monitorId: 'maya', householdId: 'h', displayName: 'Phone' }
const list = (extra = {}) => ({
  familyName: '', homeNurseryId: 'maya', canManage: true,
  nurseries: [{ id: 'maya', displayName: 'Maya', online: true }, { id: 'leo', displayName: 'Leo', online: true }], ...extra
})
const pass = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); await flushPromises() }
const callsIn = async (call: ReturnType<typeof vi.fn>, ms: number) => {
  call.mockClear()
  await pass(ms)
  return call.mock.calls.length
}
const show = async (visible: boolean) => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: visible ? 'visible' : 'hidden' })
  document.dispatchEvent(new Event('visibilitychange'))
  await flushPromises()
}
const using = async (setup: () => void) => {
  const wrapper = mount(defineComponent({ setup() { setup(); return () => h('div') } }))
  await flushPromises()
  return wrapper
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.clearAllMocks()
  credential.value = phone
  useNurseries().forget()
  useFamilyInvites().forget()
  useMonitorFamily().forget()
  api.getNurseries.mockImplementation(async () => list())
})
afterEach(() => {
  Reflect.deleteProperty(document, 'visibilityState')
  vi.useRealTimers()
})

describe('the list of nurseries', () => {
  const watchList = (every?: () => number | null) => using(() => { useNurseriesRefresh(() => phone, every) })

  it('is asked for once a minute, however many components show it', async () => {
    const first = await watchList()
    const second = await watchList()
    expect(await callsIn(api.getNurseries, HOUR)).toBe(60)
    first.unmount()
    expect(await callsIn(api.getNurseries, HOUR)).toBe(60)
    second.unmount()
    expect(await callsIn(api.getNurseries, HOUR)).toBe(0)
  })

  it('goes as fast as the one that needs it soonest, and back', async () => {
    await watchList()
    const quick = await watchList(() => 20_000)
    expect(await callsIn(api.getNurseries, 10 * MINUTE)).toBe(30)
    quick.unmount()
    expect(await callsIn(api.getNurseries, 10 * MINUTE)).toBe(10)
  })

  it('is left alone while the page is hidden, and asked for once on coming back', async () => {
    await watchList()
    await watchList()
    await show(false)
    expect(await callsIn(api.getNurseries, 8 * HOUR)).toBe(0)
    api.getNurseries.mockClear()
    await show(true)
    expect(api.getNurseries).toHaveBeenCalledTimes(1)
    expect(await callsIn(api.getNurseries, 59_000)).toBe(0)
    expect(await callsIn(api.getNurseries, 1_000)).toBe(1)
  })

  it('is not shown as current when it is old', async () => {
    await watchList()
    const { stale } = useNurseries()
    expect(await callsIn(api.getNurseries, 10 * MINUTE)).toBe(10)
    expect(stale.value).toBe(false)
    // Coming back: what was known before is old until the answer is here.
    await show(false)
    await pass(HOUR)
    let answer!: (value: unknown) => void
    api.getNurseries.mockImplementation(() => new Promise(resolve => { answer = resolve }))
    await show(true)
    expect(stale.value).toBe('checking')
    answer(list())
    await flushPromises()
    expect(stale.value).toBe(false)
    // An answer that never comes.
    await pass(89_000)
    expect(stale.value).toBe(false)
    await pass(1_000)
    expect(stale.value).toBe(true)
  })

  it('is asked for as a babysitter\'s time runs out, not up to a minute later', async () => {
    api.getNurseries.mockImplementation(async () => list({ accessEndsInSeconds: 70 }))
    await watchList()
    api.getNurseries.mockImplementation(async () => list({ accessEndsInSeconds: 10 }))
    await pass(MINUTE)
    api.getNurseries.mockRejectedValue(new MonitorApiError(401, 'no'))
    await pass(9_000)
    expect(useNurseries().refusal.value).toBeNull()
    // Asked at once, and once more 5 seconds later.
    await pass(6_500)
    expect(useNurseries().refusal.value).toEqual({ deviceId: 'd' })
    expect(await callsIn(api.getNurseries, 20_000)).toBe(0)
  })
})

describe('a check of the list that fails', () => {
  const failing = () => api.getNurseries.mockRejectedValue(new TypeError('no network'))
  beforeEach(async () => { await using(() => { useNurseriesRefresh(() => phone) }) })

  it('is repeated within 30 seconds, then no more often than usual', async () => {
    failing()
    await pass(MINUTE)
    expect(useNurseries().stale.value).toBe(true)
    expect(await callsIn(api.getNurseries, 30_000)).toBe(1)
    expect(await callsIn(api.getNurseries, 59_000)).toBe(0)
    expect(await callsIn(api.getNurseries, HOUR)).toBe(60)
    api.getNurseries.mockImplementation(async () => list())
    await pass(MINUTE)
    expect(useNurseries().stale.value).toBe(false)
    // Once there was an answer, the next failure gets its early repeat again.
    failing()
    expect(await callsIn(api.getNurseries, MINUTE)).toBe(2)
  })

  it('delays losing access by half a minute, not a whole one', async () => {
    api.getNurseries.mockRejectedValueOnce(new TypeError('no network')).mockRejectedValue(new MonitorApiError(401, 'no'))
    await pass(94_000)
    expect(useNurseries().refusal.value).toBeNull()
    await pass(1_500)
    expect(useNurseries().refusal.value).toEqual({ deviceId: 'd' })
  })
})

describe('coming back to the page', () => {
  const label = () => presenceLabel(useNurseries().list.value!.nurseries[0], useNurseries().stale.value)
  const comeBack = async () => {
    await show(false)
    await pass(HOUR)
    await show(true)
  }
  let other: Awaited<ReturnType<typeof using>>
  beforeEach(async () => { other = await using(() => { useNurseriesRefresh(() => phone) }) })

  it('says Checking… until the answer is here', async () => {
    let answer!: (value: unknown) => void
    api.getNurseries.mockImplementation(() => new Promise(resolve => { answer = resolve }))
    await comeBack()
    expect(label()).toBe('Checking…')
    await pass(9_000)
    expect(label()).toBe('Checking…')
    answer(list())
    await flushPromises()
    expect(label()).toBe('On')
    await pass(20_000)
    expect(label()).toBe('On')
  })

  it('says it too when the list is needed again after a while without it', async () => {
    other.unmount()
    const every = ref<number | null>(null)
    const wrapper = await using(() => { useNurseriesRefresh(() => phone, () => every.value) })
    await pass(HOUR)
    api.getNurseries.mockImplementation(() => new Promise(() => undefined))
    every.value = MINUTE
    await pass(1)
    expect(label()).toBe('Checking…')
    wrapper.unmount()
  })

  it('warns when that takes too long, and doesn\'t go back to Checking…', async () => {
    api.getNurseries.mockImplementation(() => new Promise(() => undefined))
    await comeBack()
    await pass(10_000)
    expect(label()).toBe('Can’t check right now')
    await pass(MINUTE)
    expect(label()).toBe('Can’t check right now')
    await show(true)
    expect(label()).toBe('Can’t check right now')
  })

  it('warns at once when it fails', async () => {
    api.getNurseries.mockRejectedValue(new TypeError('no network'))
    await comeBack()
    expect(label()).toBe('Can’t check right now')
  })

  it('gives each return its own time to answer', async () => {
    api.getNurseries.mockImplementation(() => new Promise(() => undefined))
    await comeBack()
    await pass(9_000)
    await comeBack()
    await pass(9_000)
    expect(label()).toBe('Checking…')
  })
})

it('waits a second when the server says that no time is left, rather than ask again at once', async () => {
  api.getNurseries.mockImplementation(async () => {
    await new Promise(resolve => setTimeout(resolve, 100))
    return list({ accessEndsInSeconds: 0 })
  })
  await using(() => { useNurseriesRefresh(() => phone) })
  await pass(100)
  expect(await callsIn(api.getNurseries, 999)).toBe(0)
  expect(await callsIn(api.getNurseries, 1)).toBe(1)
})

describe('two checks that fail together', () => {
  it('count as one failure, so the next is still early', async () => {
    await using(() => { useNurseriesRefresh(() => phone) })
    await pass(MINUTE)
    // The first is lost with the page hidden for a while; the second starts on coming back. Both fail at once.
    const failures: (() => void)[] = []
    api.getNurseries.mockImplementation(() => new Promise((_, reject) => { failures.push(() => reject(new TypeError('no network'))) }))
    void useNurseries().refreshNow(phone).catch(() => undefined)
    await pass(1_000)
    await show(false)
    await pass(10_000)
    await show(true)
    expect(failures).toHaveLength(2)
    failures.forEach(fail => fail())
    await flushPromises()
    api.getNurseries.mockImplementation(async () => list())
    expect(await callsIn(api.getNurseries, 29_000)).toBe(0)
    expect(await callsIn(api.getNurseries, 1_100)).toBe(1)
    expect(useNurseries().stale.value).toBe(false)
  })
})

describe('family invites', () => {
  const answer = (status: string | null) => api.getFamilyInvites.mockImplementation(async () => ({
    role: 'owner', accessExpiresAt: null, invitableRoles: [], canAddOwnDevice: true, nurseries: [], pending: [], invites: status ? [{ id: 'i1', status }] : []
  }))

  it('are asked for rarely behind the video, only while an invite is out', async () => {
    answer(null)
    await using(() => { useFamilyInvitesPolling({ open: false }) })
    expect(api.getFamilyInvites).toHaveBeenCalledTimes(1)
    expect(await callsIn(api.getFamilyInvites, 8 * HOUR)).toBe(0)
    answer('active')
    await show(true)
    expect(await callsIn(api.getFamilyInvites, HOUR)).toBe(6)
    await show(false)
    expect(await callsIn(api.getFamilyInvites, HOUR)).toBe(0)
  })

  it('are quick on the open screen, then slow if it is left open, and quick again for a new invite', async () => {
    answer(null)
    await using(() => { useFamilyInvitesPolling({ open: true }) })
    expect(await callsIn(api.getFamilyInvites, 4 * MINUTE)).toBe(30)
    await pass(2 * MINUTE)
    expect(await callsIn(api.getFamilyInvites, HOUR)).toBe(60)
    answer('active')
    api.createFamilyInvite.mockResolvedValue({ id: 'i1' })
    await useFamilyInvites().create({ kind: 'device' })
    await flushPromises()
    expect(await callsIn(api.getFamilyInvites, 4 * MINUTE)).toBe(30)
  })
})

it('settings slow down for a request that waits all day, and rest while hidden', async () => {
  credential.value = { ...phone, role: 'monitor' }
  const settings = createDefaultSettings()
  api.getFamilyDevices.mockResolvedValue({ devices: [], pending: [{ id: 'r1', status: 'pending' }] })
  mount(SettingsShell, { props: { section: 'people', settings } })
  await flushPromises()
  expect(await callsIn(api.getFamilyDevices, 4 * MINUTE)).toBe(48)
  await pass(2 * MINUTE)
  expect(await callsIn(api.getFamilyDevices, HOUR)).toBe(60)
  // The clock is set back.
  vi.setSystemTime(Date.now() - 2 * HOUR)
  expect(await callsIn(api.getFamilyDevices, 10 * MINUTE)).toBeGreaterThanOrEqual(10)
  await show(false)
  expect(await callsIn(api.getFamilyDevices, HOUR)).toBe(0)
})
