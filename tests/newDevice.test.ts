// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils'
import { shallowRef } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({ noteAddition: vi.fn(), revokeFamilyDevice: vi.fn(), removeNursery: vi.fn(), getAccount: vi.fn() }))
const refresh = vi.hoisted(() => vi.fn())
vi.mock('../utils/monitorApi', async original => ({ ...await original<typeof import('../utils/monitorApi')>(), ...api }))
vi.mock('../composables/useAccountSignIn', () => ({ canSignInHere: () => false, useAccountSignIn: () => ({}) }))
vi.mock('../composables/useNurseries', () => ({ useNurseries: () => ({ list, refreshNow: refresh, refresh }) }))

import AccountCard from '../components/family/AccountCard.vue'
import JoinRequestCard from '../components/family/JoinRequestCard.vue'
import NewDeviceNotice from '../components/family/NewDeviceNotice.vue'
import { createPairingInvite, MonitorApiError } from '../utils/monitorApi'
import { forgetAdditionsForTests } from '../utils/newConnections'
import type { NewAddition, PairingRequest } from '../types/monitor'

const list = shallowRef<unknown>(null)
const credential = { deviceId: 'd1', secret: 's', role: 'owner' as const, monitorId: 'm', householdId: 'h', displayName: 'Phone' }
const UNTIL = '2027-01-08T20:40:00Z'
const DAY = 'Friday, January 8'
const phone: NewAddition = {
  id: 5, kind: 'member_joined', at: '2027-01-01T20:40:00Z', name: 'Nana’s iPhone', person: 'Nana', role: 'caregiver', provider: null,
  by: 'Sam’s iPhone', here: false, gone: false, remove: { phone: 'nana' }
}
const tell = (...newAdditions: NewAddition[]) => { list.value = { newAdditions } }
const show = async () => {
  const wrapper = mount(NewDeviceNotice, { props: { credential } })
  await flushPromises()
  const tap = async (label: string) => {
    const button = wrapper.findAll('button').find(item => item.text().startsWith(label))
    if (!button) throw new Error(`No button "${label}" in: ${wrapper.text()}`)
    await button.trigger('click')
    await flushPromises()
  }
  return { wrapper, tap }
}

beforeEach(() => {
  vi.resetAllMocks()
  localStorage.clear()
  forgetAdditionsForTests()
  api.noteAddition.mockResolvedValue({})
  refresh.mockResolvedValue(undefined)
  list.value = null
})

describe('the notice of a new phone or nursery device', () => {
  it('is one line until it is tapped, and gone here once answered', async () => {
    tell(phone, { ...phone, id: 6, name: 'Other' })
    const { wrapper, tap } = await show()
    expect(wrapper.text()).toBe('“Nana’s iPhone” was linked ›')
    await tap('“Nana’s')
    expect(wrapper.text()).toContain('“Nana’s iPhone” was linked as Nana’s phone (caregiver) (Fri, Jan 1, 3:40 PM). It was let in on “Sam’s iPhone”.')
    await tap('I know it')
    expect(api.noteAddition).toHaveBeenCalledWith(5, credential)
    expect(wrapper.text()).toBe('“Other” was linked ›')
    forgetAdditionsForTests()
    expect((await show()).wrapper.text()).toBe('“Other” was linked ›')
  })

  it('removes the phone, or the room, and says why if it can’t', async () => {
    tell(phone)
    const { wrapper, tap } = await show()
    await tap('“Nana’s')
    api.revokeFamilyDevice.mockRejectedValueOnce(new MonitorApiError(409, 'Not before Friday', 'too_new'))
    await tap('Remove it')
    expect(wrapper.text()).toContain('Not before Friday')
    api.revokeFamilyDevice.mockResolvedValue({})
    await tap('Remove it')
    expect(api.revokeFamilyDevice).toHaveBeenLastCalledWith('nana', credential)
    expect(api.noteAddition).toHaveBeenCalledWith(5, credential)
    expect(wrapper.text()).toBe('')

    tell({ ...phone, id: 8, kind: 'nursery_added', name: 'Attic', person: null, role: null, remove: { nursery: 'attic' } })
    await flushPromises()
    await tap('“Attic” was added')
    await tap('Remove this room')
    expect(api.removeNursery).toHaveBeenCalledWith('attic', credential)
  })

  it.each([
    [{ kind: 'nursery_replaced', name: 'Blue room', person: null, role: null, remove: null }, 'put your own back'],
    [{ remove: null }, 'ask the owner'],
    [{ gone: true, remove: null }, 'It is no longer linked'],
    [{ kind: 'account_connected', person: 'Sam', name: null, role: 'owner', provider: 'google', by: null, remove: null }, 'If Sam doesn’t know about this, they can undo it on their own phone']
  ] as [Partial<NewAddition>, string][])('offers no removing where that isn’t the answer: %o', async (change, said) => {
    tell({ ...phone, ...change })
    const { wrapper } = await show()
    await wrapper.find('button').trigger('click')
    expect(wrapper.text()).toContain(said)
    expect(wrapper.text()).not.toMatch(/Remove (it|this room)/)
  })

  it('says that removing a phone also disconnects its person’s account', async () => {
    tell({ ...phone, remove: { phone: 'nana', disconnects: 'google' } })
    const { wrapper, tap } = await show()
    await tap('“Nana’s')
    expect(wrapper.text()).toContain('“Remove it” also disconnects Nana’s Google account.')
  })

  it('says that a phone became another person’s, and to remove an unknown one before changing devices', async () => {
    tell({ ...phone, kind: 'entries_merged', was: 'Nana', person: 'Sam', role: 'owner', provider: 'google', by: null })
    const { wrapper, tap } = await show()
    expect(wrapper.text()).toBe('“Nana’s iPhone” is now Sam’s phone ›')
    await tap('“Nana’s')
    expect(wrapper.text()).toContain('“Nana’s iPhone” was Nana’s phone and became Sam’s phone (owner) by signing in with Google')
    expect(wrapper.text()).toContain('Remove it before you change phones or iPads')
    expect(wrapper.text()).toContain('I know it')
  })

  it('waits behind the notice of an account', async () => {
    list.value = { newAdditions: [phone], newConnections: [{ id: 1, here: false }] }
    expect((await show()).wrapper.text()).toBe('')
  })

  it('leaves whoever has just let it in alone, until this is opened again', async () => {
    tell()
    const { wrapper } = await show()
    tell({ ...phone, here: true })
    await flushPromises()
    expect(wrapper.text()).toBe('')
    const visible = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    document.dispatchEvent(new Event('visibilitychange'))
    visible.mockRestore()
    await flushPromises()
    expect(wrapper.text()).toContain('Nana’s iPhone')
  })
})

describe('a device that has to wait', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: new Date('2027-01-02T12:00:00Z') }) })
  afterEach(() => { vi.useRealTimers() })

  it('says from when it can, in this phone’s time', async () => {
    vi.stubGlobal('fetch', async () => Response.json({ error: 'During its first 7 days', reason: 'too_new', until: UNTIL }, { status: 409 }))
    try {
      await expect(createPairingInvite(credential)).rejects.toThrow(`It can do this from ${DAY}`)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('says so where Remove is tapped', async () => {
    api.getAccount.mockResolvedValue({ providers: [], connected: null, devices: [
      { id: 'd1', displayName: 'Phone', lastSeenAt: null, current: true }, { id: 'd2', displayName: 'Old phone', lastSeenAt: null, current: false, removableFrom: UNTIL }] })
    const wrapper = mount(AccountCard, { props: { credential }, global: { stubs: { NuxtLink: true } } })
    await flushPromises()
    await wrapper.find('[aria-label="Remove Old phone"]').trigger('click')
    expect(wrapper.find('[data-testid="device-waits"]').text()).toContain(DAY)
    expect(wrapper.text()).not.toContain('Yes, remove')

    // The same list, once the time has come.
    vi.setSystemTime(new Date(UNTIL))
    await wrapper.find('[data-testid="device-waits"] button').trigger('click')
    await wrapper.find('[aria-label="Remove Old phone"]').trigger('click')
    expect(wrapper.find('[data-testid="device-waits"]').exists()).toBe(false)
    expect(wrapper.text()).toContain('Yes, remove')
  })

  it('can’t approve, and can still turn down', async () => {
    const request: PairingRequest = { id: 'r', displayName: 'New phone', status: 'pending', createdAt: UNTIL, purpose: 'member', role: 'admin', canDecide: true, approvableFrom: UNTIL }
    const wrapper = mount(JoinRequestCard, { props: { request, busy: false } })
    expect(wrapper.text()).toContain(DAY)
    expect(wrapper.findAll('button').map(button => button.text())).toEqual(['Turn down'])
  })
})
