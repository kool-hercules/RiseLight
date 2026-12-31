// @vitest-environment happy-dom
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LAST_NURSERY, NURSERY_NOT_FOUND, type DeviceCredential, type NurseryList } from '../types/monitor'

const api = vi.hoisted(() => ({
  MonitorApiError: class extends Error { constructor(public status: number, message: string) { super(message) } },
  removeNursery: vi.fn(), getFamilyDevices: vi.fn(async () => ({ devices: [] as unknown[], pending: [] })), getNurseries: vi.fn(), renameNursery: vi.fn(async () => undefined), getUnfinishedNurseryClaim: vi.fn(async () => ({ request: null })) }))
vi.mock('../utils/monitorApi', () => api)
vi.mock('../composables/useMonitorCredential', async () => {
  const { ref } = await import('vue')
  return { useMonitorCredential: () => ({ credential: ref({ deviceId: 'd', secret: 's', role: 'owner' }), ready: ref(true) }) }
})

import NurseryManager from '../components/monitor/NurseryManager.vue'
import NurserySwitcher from '../components/monitor/NurserySwitcher.vue'
import { useMonitorFamily } from '../composables/useMonitorFamily'
import { useNurseries } from '../composables/useNurseries'
import { mutedRooms, setRoomMuted } from '../utils/mutedRooms'

const credential: DeviceCredential = { deviceId: 'd', secret: 's', role: 'owner', monitorId: 'maya', householdId: 'h', displayName: 'Phone' }
const maya = { id: 'maya', displayName: 'Maya', online: true }
const leo = { id: 'leo', displayName: 'Leo', online: false }
const family = (...nurseries: NurseryList['nurseries']): NurseryList => ({ familyName: 'Our family', homeNurseryId: 'maya', canManage: true, nurseries })

const mountSwitcher = async (props = {}) => {
  const wrapper = mount(NurserySwitcher, {
    props: { credential, currentId: 'maya', state: 'connected' as const, videoAvailable: true, live: true, unavailable: false, ...props }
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

  it('marks each muted room on its tab, also for VoiceOver, until it is heard again', async () => {
    const wrapper = await mountSwitcher({ two: 'offered' })
    const marks = () => wrapper.findAll('button').map(button => button.find('[role=img][aria-label="Muted"]').exists())
    expect(marks()).toEqual([false, false, false])
    setRoomMuted('leo', true)
    await flushPromises()
    expect(marks()).toEqual([false, true, false])
    setRoomMuted('leo', false)
    await flushPromises()
    expect(marks()).toEqual([false, false, false])
    expect(mutedRooms.size).toBe(0)
  })

  it('marks the room on screen, says which other one is off, and switches on tap', async () => {
    const wrapper = await mountSwitcher()
    const [first, second] = wrapper.findAll('button')
    expect(first.text()).toBe('Maya')
    expect(first.attributes('aria-pressed')).toBe('true')
    expect(second.text()).toMatch(/Leo\s*Off/)
    expect(second.attributes('aria-pressed')).toBe('false')
    await second.trigger('click')
    expect(wrapper.emitted('switch')).toEqual([[{ id: 'leo', displayName: 'Leo' }]])
  })

  it('says shortly, and not as a fault, that an iPad may ask for the camera first', async () => {
    api.getNurseries.mockResolvedValue(family(maya, { ...leo, online: true, capture: 'unsure' }))
    const status = (await mountSwitcher()).get('.nursery-switcher__status')
    expect(status.text()).toBe('May ask first')
    expect(status.classes()).toContain('nursery-switcher__status--calm')
    useNurseries().forget()
    api.getNurseries.mockResolvedValue(family(maya, { ...leo, online: true, capture: 'blocked' }))
    expect((await mountSwitcher()).get('.nursery-switcher__status').classes()).not.toContain('nursery-switcher__status--calm')
  })

  it('has a tab for both rooms only where that is possible, and marks it instead of a room', async () => {
    expect((await mountSwitcher()).findAll('button')).toHaveLength(2)
    const offered = await mountSwitcher({ two: 'offered' })
    await offered.findAll('button')[2].trigger('click')
    expect(offered.emitted('two')).toHaveLength(1)
    const shown = await mountSwitcher({ two: 'shown', currentId: null })
    expect(shown.findAll('button').map(tab => tab.attributes('aria-pressed'))).toEqual(['false', 'false', 'true'])
    await shown.findAll('button')[2].trigger('click')
    expect(shown.emitted('two')).toBeUndefined()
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
    expect(await callsIn(2 * MINUTE)).toBe(2)
    wrapper.unmount()
    expect(await callsIn(2 * MINUTE)).toBe(0)
  })

  it('keeps asking while on a room the list no longer has, even with one left', async () => {
    api.getNurseries.mockResolvedValue(family(maya))
    const wrapper = await mountSwitcher({ currentId: 'leo', state: 'connecting', videoAvailable: false })
    expect(await callsIn(2 * MINUTE)).toBe(2)
    // Told that it was removed: nothing left to find out.
    api.getNurseries.mockResolvedValue(family())
    await wrapper.setProps({ currentId: null, unavailable: true })
    await flushPromises()
    expect(await callsIn(8 * 60 * MINUTE)).toBe(0)
    wrapper.unmount()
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
  describe('removing a nursery', () => {
    const open = async () => {
      const wrapper = mount(NurseryManager, { props: { credential } })
      await flushPromises()
      return wrapper
    }
    const press = async (wrapper: Awaited<ReturnType<typeof open>>, name: string) => {
      const button = wrapper.findAll('button').find(item => item.text() === name || item.attributes('aria-label') === name)
      expect(button, name).toBeTruthy()
      await button!.trigger('click')
      await flushPromises()
    }
    const question = (wrapper: Awaited<ReturnType<typeof open>>) => wrapper.find('[data-testid="nursery-remove"]')
    beforeEach(() => {
      api.removeNursery.mockResolvedValue({ removed: { id: 'leo', displayName: 'Leo' }, disconnected: true })
    })

    it('names the room, says what happens, and does nothing until confirmed', async () => {
      const wrapper = await open()
      await press(wrapper, 'Remove Leo')
      expect(question(wrapper).text()).toContain('Remove Leo?')
      expect(question(wrapper).text()).toContain('loses access')
      expect(question(wrapper).text()).toContain('Leo disappears for everyone in your family')
      await press(wrapper, 'Keep it')
      expect(question(wrapper).exists()).toBe(false)
      expect(api.removeNursery).not.toHaveBeenCalled()

      await press(wrapper, 'Remove Leo')
      api.getNurseries.mockResolvedValue(family(maya))
      await question(wrapper).findAll('button')[0].trigger('click')
      await flushPromises()
      expect(api.removeNursery).toHaveBeenCalledWith('leo', credential)
      expect(wrapper.find('button[aria-label="Remove Leo"]').exists()).toBe(false)
      expect(wrapper.find('[role="status"]').text()).toContain('Leo was removed')
      expect(wrapper.find('[data-testid="nursery-still-open"]').exists()).toBe(false)
    })

    it('says who will have no nursery left', async () => {
      const person = (name: string, nurseryNames: string[] | null) => ({ id: name, memberId: name, memberName: name, displayName: name, nurseryNames, revokedAt: null })
      api.getFamilyDevices.mockResolvedValue({ devices: [person('Riley', ['Leo']), person('Nana', ['Leo', 'Maya']), person('Evan', null)], pending: [] })
      await useMonitorFamily().refresh()
      const wrapper = await open()
      await press(wrapper, 'Remove Leo')
      expect(question(wrapper).text()).toContain('Riley can only watch Leo')
      expect(question(wrapper).text()).not.toMatch(/Nana|Evan/)
      useMonitorFamily().forget()
    })

    it('warns when it may still be open', async () => {
      api.removeNursery.mockResolvedValue({ removed: { id: 'leo', displayName: 'Leo' }, disconnected: false })
      const wrapper = await open()
      await press(wrapper, 'Remove Leo')
      api.getNurseries.mockResolvedValue(family(maya))
      await question(wrapper).findAll('button')[0].trigger('click')
      await flushPromises()
      expect(wrapper.find('[data-testid="nursery-still-open"]').text()).toContain('up to 15 minutes')
    })

    it('explains why the only one stays, and starts replacing its device instead', async () => {
      api.getNurseries.mockResolvedValue(family(maya))
      const wrapper = await open()
      await press(wrapper, 'Remove Maya')
      expect(question(wrapper).text()).toContain('Maya is your family’s only nursery, so it can’t be removed')
      await press(wrapper, 'Replace its iPad')
      expect(wrapper.text()).toContain('Scan the iPad’s code')
      expect(api.removeNursery).not.toHaveBeenCalled()
    })

    it('says the same when someone else removed the other one a moment ago', async () => {
      const wrapper = await open()
      await press(wrapper, 'Remove Leo')
      api.getNurseries.mockResolvedValue(family(leo))
      api.removeNursery.mockRejectedValue(new api.MonitorApiError(409, LAST_NURSERY))
      await question(wrapper).findAll('button')[0].trigger('click')
      await flushPromises()
      expect(question(wrapper).text()).toContain('only nursery')
    })

    it.each([
      ['it was already removed', new api.MonitorApiError(404, NURSERY_NOT_FOUND)],
      ['the answer got lost', new TypeError('Failed to fetch')]
    ])('checks the list before calling it a failure: %s', async (_what, cause) => {
      api.removeNursery.mockRejectedValue(cause)
      const wrapper = await open()
      await press(wrapper, 'Remove Leo')
      await question(wrapper).findAll('button')[0].trigger('click')
      await flushPromises()
      expect(wrapper.find('[role="alert"]').text()).toContain('Could not remove Leo')
      api.getNurseries.mockResolvedValue(family(maya))
      await question(wrapper).findAll('button')[0].trigger('click')
      await flushPromises()
      expect(wrapper.find('[role="alert"]').exists()).toBe(false)
      expect(wrapper.text()).toContain('Leo was removed')
    })
  })
})
