// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils'
import { ref } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DeviceCredential } from '../types/monitor'

const api = vi.hoisted(() => ({
  createNurseryClaim: vi.fn(), decideNurseryClaim: vi.fn(), getNurseries: vi.fn(), getNurseryClaimState: vi.fn(),
  getNurseryClaimStatus: vi.fn(), redeemNurseryClaim: vi.fn()
}))
vi.mock('../utils/monitorApi', async original => ({ ...await original<typeof import('../utils/monitorApi')>(), ...api }))
vi.mock('qrcode', () => ({ default: { toDataURL: async () => 'data:image/png;base64,x' } }))
vi.mock('@zxing/browser', () => ({ BrowserQRCodeReader: class {} }))
const nursery: DeviceCredential = { deviceId: 'ipad', secret: 's', role: 'monitor', monitorId: 'temp', householdId: 'own', displayName: 'Nursery device' }
const credential = ref<DeviceCredential | null>(null)
const save = vi.fn(async (value: DeviceCredential) => { credential.value = value })
vi.mock('../composables/useMonitorCredential', () => ({ useMonitorCredential: () => ({ credential, save }) }))

import JoinFamily from '../components/settings/JoinFamily.vue'
import NurseryAdd from '../components/monitor/NurseryAdd.vue'
import { useNurseries } from '../composables/useNurseries'
import { MonitorApiError } from '../utils/monitorApi'
import { parseNurseryClaim, parsePairingPayload } from '../utils/monitorSecurity'

const code = 'c'.repeat(43)
const link = `https://riselight.test/monitor/?claim=${code}`
const pending = { id: 'r1', nurseryName: "Leo's room", fingerprint: '123 456', replaces: false, familyName: 'The Gogels', requestedBy: 'iPhone' }
const before = { householdId: 'own', familyName: 'Our family', nursery: { id: 'temp', displayName: 'Nursery' }, pending: null }
const after = { householdId: 'theirs', familyName: 'The Gogels', nursery: { id: 'temp', displayName: "Leo's room" }, pending: null }
const online = (value: boolean) => ({ familyName: '', homeNurseryId: 'temp', canManage: false, nurseries: [{ id: 'temp', displayName: "Leo's room", online: value }] })

type Wrapper = ReturnType<typeof mount>
const press = async (wrapper: Wrapper, name: string) => {
  const button = wrapper.findAll('button').find(item => item.text() === name)
  if (!button) throw new Error(`No button "${name}" in: ${wrapper.text()}`)
  await button.trigger('click')
  await flushPromises()
}
const pass = async (milliseconds: number) => { await vi.advanceTimersByTimeAsync(milliseconds); await flushPromises() }
let wrapper: Wrapper

beforeEach(() => {
  vi.useFakeTimers()
  vi.resetAllMocks()
  save.mockImplementation(async value => { credential.value = value })
  credential.value = nursery
  api.getNurseryClaimState.mockResolvedValue(before)
  api.createNurseryClaim.mockResolvedValue({ claim: code, qrPayload: link, expiresAt: '', expiresInSeconds: 300 })
  api.getNurseries.mockResolvedValue(online(true))
})
afterEach(() => {
  wrapper?.unmount()
  vi.useRealTimers()
})

describe('a nursery device joining a family', () => {
  const show = async (prepare = async () => true) => {
    wrapper = mount(JoinFamily, { props: { prepare } })
    await flushPromises()
  }
  const reachRequest = async () => {
    await show()
    await press(wrapper, 'Add to an existing family')
    api.getNurseryClaimState.mockResolvedValue({ ...before, pending })
    await pass(2000)
  }

  it('shows a code, then who is asking, and takes on its new family when approved', async () => {
    await reachRequest()
    expect(wrapper.text()).toContain('Join “The Gogels”?')
    expect(wrapper.text()).toContain('123 456')
    api.decideNurseryClaim.mockResolvedValue({ status: 'approved', householdId: 'theirs', nursery: { id: 'temp', displayName: "Leo's room" } })
    await press(wrapper, 'Approve')
    expect(save).toHaveBeenCalledWith({ ...nursery, householdId: 'theirs', monitorId: 'temp' })
    expect(wrapper.text()).toContain('This is now “Leo\'s room” in “The Gogels”')
    expect(wrapper.text()).toContain('Connected.')
  })

  it('says so when it joined but its camera never connected', async () => {
    await reachRequest()
    api.getNurseries.mockResolvedValue(online(false))
    api.decideNurseryClaim.mockResolvedValue({ status: 'approved', householdId: 'theirs', nursery: { id: 'temp', displayName: "Leo's room" } })
    await press(wrapper, 'Approve')
    expect(wrapper.text()).toContain('Connecting its camera…')
    expect(wrapper.text()).not.toContain('Connected.')
    await pass(33_000)
    expect(wrapper.find('[role="alert"]').text()).toContain('nobody can watch it')
  })

  it('finds out for itself when the answer to an approval is lost', async () => {
    await reachRequest()
    api.decideNurseryClaim.mockRejectedValue(new TypeError('Failed to fetch'))
    api.getNurseryClaimState.mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValue(after)
    await press(wrapper, 'Approve')
    expect(wrapper.text()).toContain('Checking whether this device joined')
    await pass(2000)
    expect(credential.value).toMatchObject({ householdId: 'theirs', deviceId: 'ipad', secret: 's' })
    expect(wrapper.text()).toContain('This is now “Leo\'s room”')
  })

  it('offers the approval again when it really did not go through', async () => {
    await reachRequest()
    api.decideNurseryClaim.mockRejectedValue(new MonitorApiError(503, 'Service unavailable'))
    await press(wrapper, 'Approve')
    expect(wrapper.text()).toContain('did not join')
    expect(wrapper.text()).toContain('Join “The Gogels”?')
    expect(save).not.toHaveBeenCalled()
  })

  it('catches up on opening settings, if it joined and was closed before hearing', async () => {
    api.getNurseryClaimState.mockResolvedValue(after)
    await show()
    expect(credential.value?.householdId).toBe('theirs')
  })

  it('passes on why the server refused, such as phones still being paired', async () => {
    api.createNurseryClaim.mockRejectedValue(new MonitorApiError(409, 'Remove them here first'))
    await show()
    await press(wrapper, 'Add to an existing family')
    expect(wrapper.find('[role="alert"]').text()).toBe('Remove them here first')
  })

  it('stops showing a code when it runs out', async () => {
    await show()
    await press(wrapper, 'Add to an existing family')
    expect(wrapper.text()).toContain('Expires in 4:55')
    await pass(296_000)
    expect(wrapper.text()).toContain('Code expired')
    expect(wrapper.find('img').exists()).toBe(false)
  })
})

describe('a parent\'s phone adding a nursery', () => {
  const owner: DeviceCredential = { ...nursery, deviceId: 'phone', role: 'owner', householdId: 'theirs', monitorId: 'maya' }
  const rooms = { familyName: 'The Gogels', homeNurseryId: 'maya', canManage: true, nurseries: [{ id: 'maya', displayName: 'Maya', online: true }] }
  const show = async () => {
    api.getNurseries.mockResolvedValue(rooms)
    await useNurseries().refresh(owner)
    wrapper = mount(NurseryAdd, { props: { credential: owner, claim: link } })
    await flushPromises()
  }

  it('names it, shows the number to compare, and lists it once approved', async () => {
    await show()
    await wrapper.find('#nursery-name').setValue("Leo's room")
    api.redeemNurseryClaim.mockResolvedValue({ requestId: 'r1', fingerprint: '123 456', status: 'pending' })
    api.getNurseryClaimStatus.mockResolvedValue({ status: 'pending' })
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    expect(api.redeemNurseryClaim).toHaveBeenCalledWith(code, { displayName: "Leo's room" }, owner)
    expect(wrapper.text()).toContain('123 456')
    await pass(2000)
    expect(wrapper.text()).not.toContain('is in your family now')
    api.getNurseryClaimStatus.mockResolvedValue({ status: 'approved' })
    api.getNurseries.mockClear()
    await pass(2000)
    expect(wrapper.text()).toContain("Leo's room is in your family now")
    expect(api.getNurseries).toHaveBeenCalled()
  })

  it('can replace a nursery\'s device instead', async () => {
    await show()
    await wrapper.find('select').setValue('maya')
    expect(wrapper.text()).toContain('stops being its monitor')
    api.redeemNurseryClaim.mockResolvedValue({ requestId: 'r1', fingerprint: '1', status: 'pending' })
    await wrapper.find('form').trigger('submit')
    expect(api.redeemNurseryClaim).toHaveBeenCalledWith(code, { replaceNurseryId: 'maya' }, owner)
  })

  it('keeps the code when only the name was refused, and asks for a new one when it is used up', async () => {
    await show()
    await wrapper.find('#nursery-name').setValue('Maya')
    api.redeemNurseryClaim.mockRejectedValueOnce(new MonitorApiError(409, 'Another nursery already has that name'))
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    expect(wrapper.find('#nursery-name').exists()).toBe(true)
    api.redeemNurseryClaim.mockRejectedValueOnce(new MonitorApiError(410, 'That nursery code has expired'))
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    expect(wrapper.find('#nursery-name').exists()).toBe(false)
    expect(wrapper.find('[role="alert"]').text()).toContain('expired')
  })

  it('says when the nursery turned it down', async () => {
    await show()
    await wrapper.find('#nursery-name').setValue('Leo')
    api.redeemNurseryClaim.mockResolvedValue({ requestId: 'r1', fingerprint: '1', status: 'pending' })
    api.getNurseryClaimStatus.mockResolvedValue({ status: 'rejected' })
    await wrapper.find('form').trigger('submit')
    await pass(2000)
    expect(wrapper.text()).toContain('turned this down')
  })

  it('tells nursery codes and family invitations apart', () => {
    expect(parseNurseryClaim(link)).toBe(code)
    expect(parsePairingPayload(link)).toBeNull()
    expect(parseNurseryClaim(`https://riselight.test/monitor/?invite=${code}`)).toBeNull()
  })
})
