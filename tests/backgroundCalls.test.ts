// @vitest-environment happy-dom
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h, ref } from 'vue'
import type { DeviceCredential } from '../types/monitor'

// How often a page left open asks the server: the site's monthly calls are limited.

const api = vi.hoisted(() => ({ getNurseries: vi.fn(), getNurseryPresence: vi.fn(), getFamilyInvites: vi.fn(), createFamilyInvite: vi.fn(), getFamilyDevices: vi.fn() }))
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

describe('the list from a server that gives passes', () => {
  const room = { online: true, lastSeenAt: null, capture: 'ready' as const }
  const { list: known, stale, refusal, answeredLook, looks, refresh, refreshNow } = useNurseries()
  const names = () => known.value!.nurseries.map(({ displayName, online }) => [displayName, online])
  let given = 0
  const counts = () => [api.getNurseries.mock.calls.length, api.getNurseryPresence.mock.calls.length]
  const during = async (work: () => unknown) => {
    api.getNurseries.mockClear()
    api.getNurseryPresence.mockClear()
    await work()
    return counts()
  }
  let first: Awaited<ReturnType<typeof using>>
  beforeEach(async () => {
    given = 0
    api.getNurseries.mockImplementation(async () => list({ pass: `pass ${++given}` }))
    api.getNurseryPresence.mockImplementation(async () => ({ presence: { maya: room, leo: room }, accessEndsInSeconds: null, pass: `pass ${++given}` }))
    first = await using(() => { useNurseriesRefresh(() => phone) })
  })

  it('needs the whole list only once while nothing but time passes, and shows each newest answer', async () => {
    expect(await during(() => pass(HOUR))).toEqual([0, 60])
    expect(answeredLook.value).toBe(looks())
    // Each with the pass of the answer before.
    expect(api.getNurseryPresence.mock.calls.slice(0, 2).map(([, text]) => text)).toEqual(['pass 1', 'pass 2'])
    expect(stale.value).toBe(false)
    expect(names()).toEqual([['Maya', true], ['Leo', true]])
    api.getNurseryPresence.mockResolvedValueOnce({ presence: { maya: { ...room, online: false }, leo: room }, pass: 'next' })
    await pass(MINUTE)
    expect(names()).toEqual([['Maya', false], ['Leo', true]])
    expect(known.value).toMatchObject({ canManage: true, homeNurseryId: 'maya' })
  })

  it('keeps what a short answer says nothing about: a wait, and who is new', async () => {
    const news = { newAdditions: [{ id: 5, listedIn: [4] }], newConnections: [{ id: 4 }] }
    api.getNurseries.mockImplementation(async () => ({
      ...list({ pass: 'waits' }), ...news, nurseries: [{ id: 'maya', displayName: 'Maya', ...room, removableFrom: '2027-01-08T20:40:00Z' }, { id: 'leo', displayName: 'Leo', ...room }]
    }))
    await refreshNow(phone)
    expect(await during(() => pass(3 * MINUTE))).toEqual([0, 3])
    expect(known.value).toMatchObject(news)
    expect(known.value!.nurseries.map(({ removableFrom }) => removableFrom)).toEqual(['2027-01-08T20:40:00Z', undefined])
  })

  it('takes the whole list instead whenever the server sends that', async () => {
    api.getNurseryPresence.mockResolvedValueOnce({ ...list({ pass: 'new' }), nurseries: [{ id: 'leo', displayName: 'Leonard', online: true }] })
    await pass(MINUTE)
    expect(names()).toEqual([['Leonard', true]])
    await pass(MINUTE)
    expect(api.getNurseryPresence).toHaveBeenLastCalledWith(phone, 'new')
  })

  it('keeps nothing an iPad was before, like asleep, once the server no longer says so', async () => {
    api.getNurseries.mockImplementation(async () => ({
      ...list({ pass: 'asleep' }), nurseries: [{ id: 'maya', displayName: 'Maya', ...room, asleep: true, notices: { hears: true, sees: null } }, { id: 'leo', displayName: 'Leo', ...room, returning: true, arriving: true }]
    }))
    await refreshNow(phone)
    expect(known.value!.nurseries[0].asleep).toBe(true)
    await pass(MINUTE)
    expect(api.getNurseryPresence).toHaveBeenLastCalledWith(phone, 'asleep')
    expect(known.value!.nurseries).toEqual([{ id: 'maya', displayName: 'Maya', ...room }, { id: 'leo', displayName: 'Leo', ...room }])
  })

  it('keeps what a short answer says nothing of, also fields from later', async () => {
    api.getNurseries.mockImplementation(async () => ({
      ...list({ pass: 'more', newAdditions: [{ id: 1 }] }), nurseries: [{ id: 'maya', displayName: 'Maya', ...room, removableFrom: '2027-01-08' }, { id: 'new', displayName: 'New', ...room, asleep: true }]
    }))
    await refreshNow(phone)
    await pass(MINUTE)
    expect(api.getNurseryPresence).toHaveBeenLastCalledWith(phone, 'more')
    expect(known.value).toMatchObject({ newAdditions: [{ id: 1 }], nurseries: [{ removableFrom: '2027-01-08' }, { asleep: true }] })
  })

  it('ignores an answer that comes after a newer one', async () => {
    let late!: () => void
    api.getNurseryPresence.mockImplementationOnce(() => new Promise(resolve => { late = () => resolve({ presence: { maya: { ...room, online: false } }, accessEndsInSeconds: 5, pass: 'late' }) }))
    await pass(MINUTE)
    // It is given up, and asked again.
    await pass(MINUTE + 30_000)
    expect(names()).toEqual([['Maya', true], ['Leo', true]])
    late()
    await flushPromises()
    expect(names()).toEqual([['Maya', true], ['Leo', true]])
    await pass(MINUTE)
    expect(api.getNurseryPresence.mock.lastCall![1]).not.toBe('late')
  })

  it('gives whoever asks while a look on the timer is under way the whole list, from after they asked', async () => {
    let answer!: () => void
    api.getNurseryPresence.mockImplementationOnce(() => new Promise(resolve => { answer = () => resolve({ presence: {}, accessEndsInSeconds: null, pass: 'late' }) }))
    await pass(MINUTE)
    expect(await during(async () => {
      const asked = Promise.all([refresh(phone), refresh(phone)])
      answer()
      await pass(10_000)
      await asked
    })).toEqual([1, 0])
  })

  it('asks for the whole list on a tap, on coming back, and when a room changes', async () => {
    expect(await during(() => refreshNow(phone))).toEqual([1, 0])
    await pass(10_000)
    expect(await during(() => refresh(phone))).toEqual([1, 0])
    await show(false)
    await pass(HOUR)
    expect(await during(() => show(true))).toEqual([1, 0])
  })

  it('asks for the whole list while somebody is changing something, like adding an iPad', async () => {
    const quick = await using(() => { useNurseriesRefresh(() => phone, () => 20_000) })
    await pass(20_000)
    expect(await during(() => pass(5 * MINUTE))).toEqual([15, 0])
    quick.unmount()
    await pass(MINUTE)
    expect(await during(() => pass(5 * MINUTE))).toEqual([0, 5])
  })

  it('asks for the whole list after a look that failed', async () => {
    api.getNurseryPresence.mockRejectedValueOnce(new TypeError('no network'))
    await pass(MINUTE)
    expect(stale.value).toBe(true)
    expect(await during(() => pass(30_000))).toEqual([1, 0])
    expect(stale.value).toBe(false)
  })

  it('ends this phone\'s access like any other look, after a second refusal', async () => {
    api.getNurseryPresence.mockRejectedValue(new MonitorApiError(401, 'no'))
    api.getNurseries.mockRejectedValue(new MonitorApiError(401, 'no'))
    await pass(MINUTE)
    expect(refusal.value).toBeNull()
    await pass(6_000)
    expect(refusal.value).toEqual({ deviceId: 'd' })
  })

  it('asks for the whole list the moment a babysitter\'s time runs out', async () => {
    api.getNurseryPresence.mockResolvedValue({ presence: { maya: room, leo: room }, accessEndsInSeconds: 10, pass: 'short' })
    await pass(MINUTE)
    expect(await during(() => pass(10_000))).toEqual([1, 0])
  })

  it('never takes a pass to another family, or to a server that gives none', async () => {
    useNurseries().forget()
    expect(await during(() => pass(MINUTE))).toEqual([1, 0])
    api.getNurseries.mockImplementation(async () => list())
    api.getNurseryPresence.mockImplementation(async () => list())
    await pass(MINUTE)
    expect(await during(() => pass(10 * MINUTE))).toEqual([10, 0])
    first.unmount()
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
    expect(await callsIn(api.getFamilyInvites, HOUR)).toBe(4)
    await show(false)
    expect(await callsIn(api.getFamilyInvites, HOUR)).toBe(0)
  })

  it('are asked for behind the video at the same moments on every phone, just after the quarters of an hour', async () => {
    vi.setSystemTime(new Date('2027-01-01T20:07:12Z'))
    answer('active')
    await using(() => { useFamilyInvitesPolling({ open: false }) })
    const asked: string[] = []
    api.getFamilyInvites.mockImplementation(async () => {
      asked.push(new Date().toISOString().slice(11, 19))
      return { role: 'owner', accessExpiresAt: null, invitableRoles: [], canAddOwnDevice: true, nurseries: [], pending: [], invites: [{ id: 'i1', status: 'active' }] }
    })
    await pass(HOUR)
    expect(asked).toEqual(['20:15:30', '20:30:30', '20:45:30', '21:00:30'])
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
