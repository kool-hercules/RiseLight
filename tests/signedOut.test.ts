// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const platform = vi.hoisted(() => ({ native: true }))
vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => platform.native, getPlatform: () => 'ios' }, registerPlugin: () => ({}) }))
const api = vi.hoisted(() => ({ getNurseries: vi.fn() }))
vi.mock('../utils/monitorApi', async original => ({ ...await original<typeof import('../utils/monitorApi')>(), ...api }))

import SignedOut from '../components/family/SignedOut.vue'
import { useNurseries } from '../composables/useNurseries'
import { MonitorApiError } from '../utils/monitorApi'

const credential = { deviceId: 'p', secret: 's', role: 'owner', monitorId: 'm', householdId: 'h', displayName: 'Phone' } as const
const list = { familyName: '', homeNurseryId: 'm', canManage: true, nurseries: [] }
const leave = vi.fn()
const show = () => mount(SignedOut, { props: { credential, leave } })
const tap = async (wrapper: ReturnType<typeof show>, name: string) => {
  await wrapper.findAll('button').find(button => button.text() === name)!.trigger('click')
  await flushPromises()
}

beforeEach(() => {
  vi.useFakeTimers()
  leave.mockReset()
  platform.native = true
  useNurseries().forget()
})
afterEach(() => { vi.useRealTimers() })

it('gives a link up only after the server has refused it twice, and says meanwhile what it does', async () => {
  api.getNurseries.mockRejectedValue(new MonitorApiError(401, 'no'))
  const wrapper = show()
  await tap(wrapper, 'Link this phone again')
  expect(wrapper.text()).toContain('Checking this phone’s link…')
  expect(leave).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(6_000)
  expect(leave).toHaveBeenCalledWith('/link/')
  wrapper.unmount()
})

it.each(['Link this phone again', 'I have an invitation'])('keeps a link that is good after all: %s', async way => {
  api.getNurseries.mockResolvedValue(list)
  const wrapper = show()
  if (way !== 'Link this phone again') await tap(wrapper, 'None of my phones work')
  await tap(wrapper, way)
  expect(wrapper.emitted('allowed')).toHaveLength(1)
  expect(leave).not.toHaveBeenCalled()
  wrapper.unmount()
})

it('does not count refusals from before the tap: let in meanwhile, one stray refusal gives nothing up', async () => {
  api.getNurseries.mockReset().mockRejectedValue(new MonitorApiError(401, 'no'))
  const before = useNurseries().checkAccess(credential)
  await vi.advanceTimersByTimeAsync(6_000)
  expect(await before).toBe('refused')
  api.getNurseries.mockReset().mockResolvedValue(list).mockRejectedValueOnce(new MonitorApiError(401, 'no'))
  const wrapper = show()
  await tap(wrapper, 'Link this phone again')
  await vi.advanceTimersByTimeAsync(6_000)
  expect(leave).not.toHaveBeenCalled()
  expect(wrapper.emitted('allowed')).toHaveLength(1)
  wrapper.unmount()
})

it('keeps the link while there is no answer, says so, and can be tapped again', async () => {
  const wrapper = show()
  for (const answer of [() => Promise.reject(new MonitorApiError(503, 'down')), () => new Promise(() => undefined)]) {
    api.getNurseries.mockImplementation(answer)
    await tap(wrapper, 'Link this phone again')
    await vi.advanceTimersByTimeAsync(46_000)
    expect(wrapper.text()).toContain('nothing has changed')
    expect(wrapper.text()).toContain('Link this phone again')
  }
  expect(leave).not.toHaveBeenCalled()
  wrapper.unmount()
})

it.each([[12_000, 1], [22_000, 2]])('gets through when each answer takes %i ms, and gives up nothing before the second', async (slow, taps) => {
  api.getNurseries.mockReset().mockImplementation(() => new Promise((_, reject) => { setTimeout(() => reject(new MonitorApiError(401, 'no')), slow) }))
  const wrapper = show()
  for (let tapped = 0; tapped < taps; tapped++) {
    await tap(wrapper, 'Link this phone again')
    expect(leave).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(45_500)
  }
  expect(leave).toHaveBeenCalledWith('/link/')
  expect(api.getNurseries).toHaveBeenCalledTimes(2)
  wrapper.unmount()
})

it('says what to do when the app does not answer', async () => {
  api.getNurseries.mockRejectedValue(new MonitorApiError(401, 'no'))
  leave.mockReturnValue(new Promise(() => undefined))
  const wrapper = show()
  await tap(wrapper, 'Link this phone again')
  await vi.advanceTimersByTimeAsync(25_000)
  expect(wrapper.text()).toContain('Close the app fully, then open it again.')
  wrapper.unmount()
})

it('tells the app’s link from one made in a browser, only in the app', () => {
  expect(show().text()).toContain('This app has its own link.')
  platform.native = false
  expect(show().text()).not.toContain('This app has its own link.')
})
