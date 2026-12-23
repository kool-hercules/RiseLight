// @vitest-environment happy-dom
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DeviceCredential, NurseryList } from '../types/monitor'

const api = vi.hoisted(() => ({ getNurseries: vi.fn(), renameNursery: vi.fn(async () => undefined), getUnfinishedNurseryClaim: vi.fn(async () => ({ request: null })) }))
vi.mock('../utils/monitorApi', () => api)

import NurseryManager from '../components/monitor/NurseryManager.vue'
import NurserySwitcher from '../components/monitor/NurserySwitcher.vue'
import { useNurseries } from '../composables/useNurseries'

const credential: DeviceCredential = { deviceId: 'd', secret: 's', role: 'owner', monitorId: 'maya', householdId: 'h', displayName: 'Phone' }
const maya = { id: 'maya', displayName: 'Maya', online: true }
const leo = { id: 'leo', displayName: 'Leo', online: false }
const family = (...nurseries: NurseryList['nurseries']): NurseryList => ({ familyName: 'Our family', homeNurseryId: 'maya', canManage: true, nurseries })

const mountSwitcher = async (props = {}) => {
  const wrapper = mount(NurserySwitcher, {
    props: { credential, currentId: 'maya', state: 'connected' as const, videoAvailable: true, unavailable: false, ...props }
  })
  await flushPromises()
  return wrapper
}

enableAutoUnmount(afterEach)

describe('nursery switcher', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useNurseries().forget()
    api.getNurseries.mockResolvedValue(family(maya, leo))
  })

  it('shows nothing for a family with one nursery, or on a server without nurseries', async () => {
    api.getNurseries.mockResolvedValue(family(maya))
    expect((await mountSwitcher()).find('button').exists()).toBe(false)
    useNurseries().forget()
    api.getNurseries.mockResolvedValue({})
    expect((await mountSwitcher()).find('button').exists()).toBe(false)
  })

  it('marks the live room, warns about a camera that is off, and switches on tap', async () => {
    const wrapper = await mountSwitcher()
    const [first, second] = wrapper.findAll('button')
    expect(first.text()).toMatch(/Maya\s*Live/)
    expect(first.attributes('aria-pressed')).toBe('true')
    expect(second.text()).toMatch(/Leo\s*Camera off/)
    expect(second.attributes('aria-pressed')).toBe('false')
    await second.trigger('click')
    expect(wrapper.emitted('switch')).toEqual([[{ id: 'leo', displayName: 'Leo' }]])
  })

  it('never says Live before the room is', async () => {
    expect((await mountSwitcher({ state: 'connecting', videoAvailable: false })).text()).toContain('Connecting')
    expect((await mountSwitcher({ videoAvailable: false })).text()).toContain('No picture yet')
    expect((await mountSwitcher({ state: 'reconnecting' })).text()).not.toContain('Live')
  })

  it('checks which cameras are on again when the room changes, so "Camera off" is not left over', async () => {
    const wrapper = await mountSwitcher()
    api.getNurseries.mockResolvedValue(family(maya, { ...leo, online: true }))
    await wrapper.setProps({ currentId: 'leo', videoAvailable: false })
    await flushPromises()
    await wrapper.setProps({ currentId: 'maya' })
    expect(wrapper.text()).not.toContain('Camera off')
  })

  it('offers the one room left when the current one was taken away, with none marked live', async () => {
    api.getNurseries.mockResolvedValue(family(leo))
    const wrapper = await mountSwitcher({ unavailable: true, state: 'error', videoAvailable: false })
    expect(wrapper.findAll('button')).toHaveLength(1)
    expect(wrapper.find('[aria-pressed="true"]').exists()).toBe(false)
  })
})

describe('how often the switcher asks for the rooms', () => {
  const MINUTE = 60_000
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()
    useNurseries().forget()
  })
  afterEach(() => vi.useRealTimers())
  const callsIn = async (milliseconds: number) => {
    api.getNurseries.mockClear()
    await vi.advanceTimersByTimeAsync(milliseconds)
    return api.getNurseries.mock.calls.length
  }

  it('lets the database sleep all night when there is one nursery', async () => {
    api.getNurseries.mockResolvedValue(family(maya))
    const wrapper = await mountSwitcher()
    expect(api.getNurseries).toHaveBeenCalledTimes(1)
    expect(await callsIn(8 * 60 * MINUTE)).toBe(0)
    // A second nursery added meanwhile shows up on coming back to the page.
    api.getNurseries.mockResolvedValue(family(maya, leo))
    document.dispatchEvent(new Event('visibilitychange'))
    await flushPromises()
    expect(wrapper.findAll('button')).toHaveLength(2)
    expect(await callsIn(2 * MINUTE)).toBe(4)
    wrapper.unmount()
    expect(await callsIn(2 * MINUTE)).toBe(0)
  })

  it('keeps asking until it knows how many there are', async () => {
    api.getNurseries.mockRejectedValue(new Error('offline'))
    const wrapper = await mountSwitcher()
    api.getNurseries.mockResolvedValue(family(maya))
    expect(await callsIn(5 * MINUTE)).toBe(1)
    wrapper.unmount()
  })
})

describe('nursery manager', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useNurseries().forget()
    api.getNurseries.mockResolvedValue(family(maya, leo))
  })

  it('renames a room, and shows why when it can\'t', async () => {
    const wrapper = mount(NurseryManager, { props: { credential } })
    await flushPromises()
    await wrapper.find('button[aria-label="Rename Leo"]').trigger('click')
    api.renameNursery.mockRejectedValueOnce(new Error('Another nursery already has that name'))
    await wrapper.find('input').setValue('Maya')
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    expect(wrapper.find('[role="alert"]').text()).toBe('Another nursery already has that name')
    await wrapper.find('input').setValue('Leo room')
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    expect(api.renameNursery).toHaveBeenLastCalledWith('leo', 'Leo room', credential)
    expect(wrapper.find('form').exists()).toBe(false)
  })
})
