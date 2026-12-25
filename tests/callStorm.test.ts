// @vitest-environment happy-dom
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h, ref } from 'vue'
import type { DeviceCredential } from '../types/monitor'

// A page left open must never use up the site's monthly calls, whatever the
// server and the network do. Every call of a simulated hour is counted, with
// answers that take time: an instant one hides a check that starts too soon.

const api = vi.hoisted(() => ({ getNurseries: vi.fn(), getFamilyInvites: vi.fn(), getFamilyDevices: vi.fn() }))
const credential = ref<DeviceCredential | null>(null)
vi.mock('../utils/monitorApi', async original => ({ ...await original<typeof import('../utils/monitorApi')>(), ...api }))
vi.mock('../composables/useMonitorCredential', () => ({ useMonitorCredential: () => ({ credential, ready: ref(true), load: async () => undefined }) }))

import SettingsShell from '../components/settings/SettingsShell.vue'
import { useFamilyInvites, useFamilyInvitesPolling } from '../composables/useFamilyInvites'
import { useMonitorFamily } from '../composables/useMonitorFamily'
import { useNurseries, useNurseriesRefresh } from '../composables/useNurseries'
import { createCallGate, GIVE_UP_MS } from '../utils/callGate'
import { MonitorApiError } from '../utils/monitorApi'
import { createDefaultSettings } from '../utils/settings'

enableAutoUnmount(afterEach)
const SECOND = 1_000
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE
const phone: DeviceCredential = { deviceId: 'd', secret: 's', role: 'viewer', monitorId: 'maya', householdId: 'h', displayName: 'Phone' }

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const pass = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); await flushPromises() }
const using = (setup: () => void) => mount(defineComponent({ setup() { setup(); return () => h('div') } }))
const show = (visible: boolean) => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: visible ? 'visible' : 'hidden' })
  document.dispatchEvent(new Event('visibilitychange'))
}

interface Call { at: number; end: number }
let calls: Call[] = []
/** What the nth call since the trouble began does. */
type Trouble = (n: number) => 'answer' | 'fail' | 'refuse' | 'never'
type Delay = (n: number) => number
const serve = (what: { [key: string]: unknown } | (() => unknown), trouble: Trouble, delay: Delay) => {
  let n = 0
  return async () => {
    const call: Call = { at: performance.now(), end: Infinity }
    calls.push(call)
    // A page that has run away would keep the test busy for good.
    if (calls.length > 5_000) return new Promise(() => undefined)
    n++
    const outcome = trouble(n)
    if (outcome === 'never') return new Promise(() => undefined)
    const ms = delay(n)
    if (ms) await sleep(ms)
    call.end = performance.now()
    if (outcome === 'fail') throw new TypeError('no network')
    if (outcome === 'refuse') throw new MonitorApiError(401, 'no')
    return typeof what === 'function' ? what() : what
  }
}
const expectApart = () => {
  calls.slice(1).forEach((call, index) => {
    const before = calls[index]
    expect(call.at - before.at, `gap before call ${index + 2}`).toBeGreaterThanOrEqual(5 * SECOND)
    expect(call.at, `call ${index + 2} while another is under way`).toBeGreaterThanOrEqual(Math.min(before.end, before.at + GIVE_UP_MS))
  })
}

const troubles: [string, Trouble][] = [
  ['all is well', () => 'answer'],
  ['one check fails', n => n === 1 ? 'fail' : 'answer'],
  ['every other check fails', n => n % 2 ? 'fail' : 'answer'],
  ['every check fails', () => 'fail'],
  ['nothing is ever answered', () => 'never'],
  ['one check is never answered', n => n === 1 ? 'never' : 'answer'],
  ['every check is refused', () => 'refuse'],
  ['one check is refused', n => n === 1 ? 'refuse' : 'answer']
]
const delays: [string, Delay][] = [
  ['at once', () => 0], ['after 20 ms', () => 20], ['after 100 ms', () => 100], ['after 300 ms', () => 300],
  ['after 5 s', () => 5 * SECOND], ['after 40 s', () => 40 * SECOND],
  // Later calls overtake earlier ones that were given up on.
  ['out of order', n => [45 * SECOND, 20, 5 * SECOND, 35 * SECOND, 300][n % 5]]
]
const cases = troubles.flatMap(([trouble, does]) => delays.map(([delay, takes]) => ({ trouble, does, delay, takes })))

beforeEach(() => {
  vi.useFakeTimers()
  vi.clearAllMocks()
  credential.value = phone
  useNurseries().forget()
  useFamilyInvites().forget()
  useMonitorFamily().forget()
  calls = []
})
afterEach(() => {
  Reflect.deleteProperty(document, 'visibilityState')
  vi.useRealTimers()
})

const list = (extra = {}) => ({
  familyName: '', homeNurseryId: 'maya', canManage: true, nurseries: [{ id: 'maya', displayName: 'Maya', online: true }], ...extra
})

describe('an hour of the list of nurseries', () => {
  /** Opened and settled, then the trouble starts. */
  const open = async (every?: () => number | null) => {
    api.getNurseries.mockImplementation(async () => list())
    using(() => { useNurseriesRefresh(() => phone, every) })
    using(() => { useNurseriesRefresh(() => phone, every) })
    await pass(50 * SECOND)
  }

  it.each(cases)('when $trouble, and answers come $delay', async ({ trouble, does, takes }) => {
    await open()
    api.getNurseries.mockImplementation(serve(list, does, takes))
    await pass(HOUR)
    expectApart()
    // A refusal is asked about once more each time, and a first failure is repeated after 30 seconds.
    const most: Record<string, number> = { 'every check is refused': 122, 'every other check fails': 82 }
    expect(calls.length).toBeLessThanOrEqual(most[trouble] ?? 63)
    // And it goes on asking.
    expect(calls.length).toBeGreaterThanOrEqual(55)
  })

  it.each(cases)('and never runs away even if something wants it all the time, when $trouble, and answers come $delay', async ({ does, takes }) => {
    await open()
    let wanted = 0
    using(() => { useNurseriesRefresh(() => phone, () => wanted) })
    await pass(10 * SECOND)
    wanted = 1
    api.getNurseries.mockImplementation(serve(() => list({ accessEndsInSeconds: 0 }), does, takes))
    await pass(HOUR)
    // Its 20 at first, then one every 30 seconds.
    expect(calls.length).toBeLessThanOrEqual(142)
  })

  it('when events keep coming', async () => {
    await open()
    api.getNurseries.mockImplementation(serve(list, () => 'answer', () => 100))
    for (let i = 0; i < 3_600; i++) {
      void useNurseries().refresh(phone).catch(() => undefined)
      if (i % 3 === 0) show(false)
      if (i % 3 === 1) show(true)
      await pass(SECOND)
    }
    expect(calls.length).toBeLessThanOrEqual(142)
  })

  it('when the clock keeps being set back', async () => {
    await open()
    api.getNurseries.mockImplementation(serve(list, n => n % 3 ? 'answer' : 'fail', () => 100))
    for (let i = 0; i < 60; i++) {
      vi.setSystemTime(Date.now() - 2 * HOUR)
      await pass(MINUTE)
    }
    expectApart()
    expect(calls.length).toBeLessThanOrEqual(142)
  })
})

describe('an hour of the other timers', () => {
  const invites = (status: string) => ({
    role: 'owner', accessExpiresAt: null, invitableRoles: [], canAddOwnDevice: true, nurseries: [], pending: [], invites: [{ id: 'i1', status }]
  })
  it.each(cases)('invites, when $trouble, and answers come $delay', async ({ does, takes }) => {
    api.getFamilyInvites.mockImplementation(async () => invites('active'))
    using(() => { useFamilyInvitesPolling({ open: false }) })
    using(() => { useFamilyInvitesPolling({ open: true }) })
    await pass(6 * SECOND)
    api.getFamilyInvites.mockImplementation(serve(() => invites('active'), does, takes))
    await pass(HOUR)
    expectApart()
    // 5 quick minutes, 55 slow ones, and the page behind.
    expect(calls.length).toBeLessThanOrEqual(38 + 55 + 7)
    expect(calls.length).toBeGreaterThanOrEqual(30)
  })

  const settings = async () => {
    credential.value = { ...phone, role: 'monitor' }
    api.getFamilyDevices.mockImplementation(async () => waiting)
    mount(SettingsShell, { props: { section: 'people', settings: createDefaultSettings() } })
    await pass(100)
  }
  const waiting = { devices: [], pending: [{ id: 'r1', status: 'pending' }] }
  it.each(cases)('Settings, when $trouble, and answers come $delay', async ({ does, takes }) => {
    await settings()
    api.getFamilyDevices.mockImplementation(serve(waiting, does, takes))
    await pass(HOUR)
    expectApart()
    expect(calls.length).toBeLessThanOrEqual(61 + 55)
    expect(calls.length).toBeGreaterThanOrEqual(30)
  })

  it('Settings, after the clock was set back 2 hours', async () => {
    await settings()
    await pass(10 * MINUTE)
    vi.setSystemTime(Date.now() - 2 * HOUR)
    api.getFamilyDevices.mockImplementation(serve(waiting, () => 'answer', () => 100))
    for (let hour = 0; hour < 4; hour++) {
      calls = []
      await pass(HOUR)
      // The hour in which the clock passes the moment the request came in is quick again.
      expect(calls.length, `hour ${hour + 1}`).toBeLessThanOrEqual(hour === 1 ? 145 : 61)
      expect(calls.length).toBeGreaterThanOrEqual(50)
    }
  })
})

describe('the gate itself', () => {
  it('lets a timer through every 5 seconds at most, and an event sooner but only once', async () => {
    const gate = createCallGate(10)
    const call = async () => undefined
    expect(gate.wait()).toBe(0)
    await gate.run(call)
    expect(gate.wait()).toBe(5_000)
    expect(gate.wait('event')).toBe(0)
    await gate.run(call)
    expect(gate.wait('event')).toBe(5_000)
    expect(gate.wait('tap')).toBe(0)
    await pass(5_000)
    expect(gate.wait()).toBe(0)
  })

  it('never makes a call that was waiting for a family this phone has left', async () => {
    const gate = createCallGate(10)
    const call = vi.fn(async () => undefined)
    await gate.run(call)
    await gate.run(call)
    const waiting = gate.enter(call).catch((cause: Error) => cause.message)
    gate.reset()
    await pass(MINUTE)
    expect(await waiting).toBe('No longer wanted')
    expect(call).toHaveBeenCalledTimes(2)
    expect(gate.wait()).toBe(0)
  })

  it('holds everything back while a call is under way, until it is given up on', async () => {
    const gate = createCallGate(10)
    const lost = gate.run(() => new Promise(() => undefined)).catch((cause: Error) => cause.message)
    expect(gate.wait('tap')).toBe(GIVE_UP_MS)
    let started = false
    void gate.enter(async () => { started = true }, 'tap')
    await pass(GIVE_UP_MS - 1)
    expect(started).toBe(false)
    await pass(1)
    expect(started).toBe(true)
    expect(await lost).toBe('No answer in time')
  })
})
