// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'

const api = vi.hoisted(() => ({
  getFamilyInvites: vi.fn(), createFamilyInvite: vi.fn(), cancelFamilyInvite: vi.fn(), decidePairing: vi.fn()
}))
const share = vi.hoisted(() => ({ canShare: vi.fn(async () => ({ value: true })), share: vi.fn(async (_: unknown) => ({})) }))
const credential = ref<unknown>({ deviceId: 'o', secret: 's', role: 'owner', monitorId: 'm', householdId: 'h', displayName: 'Evan' })

vi.mock('../utils/monitorApi', async original => ({ ...await original<typeof import('../utils/monitorApi')>(), ...api }))
vi.mock('../composables/useMonitorCredential', () => ({ useMonitorCredential: () => ({ credential, load: async () => undefined }) }))
vi.mock('@capacitor/share', () => ({ Share: share }))
vi.mock('qrcode', () => ({ default: { toDataURL: async () => 'data:image/png;base64,qr' } }))

import FamilyInvites from '../components/family/FamilyInvites.vue'
import { useFamilyInvites } from '../composables/useFamilyInvites'
import { MonitorApiError } from '../utils/monitorApi'

const later = new Date(Date.now() + 86_400_000).toISOString()
const link = `https://riselight.netlify.app/join/#i=${'t'.repeat(43)}`
const response = (extra = {}) => ({
  role: 'owner', accessExpiresAt: null, invitableRoles: ['admin', 'caregiver', 'sitter'], canAddOwnDevice: true,
  nurseries: [{ id: 'n1', displayName: 'Nursery' }], invites: [], pending: [], ...extra
})
const invite = (extra = {}) => ({
  id: 'i1', kind: 'member', role: 'caregiver', label: 'Grandma', status: 'active', createdAt: new Date().toISOString(),
  expiresAt: later, canCancel: true, ...extra
})
const request = (extra = {}) => ({
  id: 'r1', displayName: 'Grandma Sue', fingerprint: '482109', status: 'pending', createdAt: new Date().toISOString(),
  purpose: 'member', role: 'caregiver', label: 'Grandma', invitedBy: 'Evan', canDecide: true, ...extra
})
const open = async (data = {}) => {
  api.getFamilyInvites.mockResolvedValue(response(data))
  const wrapper = mount(FamilyInvites)
  await flushPromises()
  return wrapper
}
const press = async (wrapper: Awaited<ReturnType<typeof open>>, name: string) => {
  const button = wrapper.findAll('button').find(item => item.text() === name)
  expect(button, name).toBeTruthy()
  await button!.trigger('click')
  await flushPromises()
}

beforeEach(() => {
  vi.clearAllMocks()
  useFamilyInvites().forget()
  api.createFamilyInvite.mockResolvedValue({ id: 'i1', kind: 'member', link, code: 'RL-7K2M9-QXDPA', expiresAt: later })
  api.cancelFamilyInvite.mockResolvedValue({ cancelled: true })
  api.decidePairing.mockResolvedValue({})
})
afterEach(() => { document.body.innerHTML = '' })

describe('inviting someone', () => {
  it('makes a caregiver invitation by default and shares its link', async () => {
    const wrapper = await open()
    await press(wrapper, 'Invite someone')
    await wrapper.find('#invite-label').setValue('Grandma')
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    expect(api.createFamilyInvite.mock.calls[0][0]).toEqual({ kind: 'member', role: 'caregiver', label: 'Grandma', expiresInSeconds: 86_400 })
    expect(wrapper.text()).toContain('RL-7K2M9-QXDPA')
    await press(wrapper, 'Share link')
    expect(share.share).toHaveBeenCalledWith(expect.objectContaining({ url: link }))
    wrapper.unmount()
  })

  it('says nothing when the share sheet is closed, and points to copying when it fails', async () => {
    const wrapper = await open()
    await press(wrapper, 'Add another phone of mine')
    share.share.mockRejectedValueOnce(new Error('Share canceled'))
    await press(wrapper, 'Share link')
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
    share.share.mockRejectedValueOnce(new Error('boom'))
    await press(wrapper, 'Share link')
    expect(wrapper.find('[role="alert"]').text()).toContain('Copy the link')
    wrapper.unmount()
  })

  it('gives a sitter an end time, and asks for one that is still to come', async () => {
    const wrapper = await open()
    await press(wrapper, 'Invite someone')
    await wrapper.find('input[value="sitter"]').setValue()
    await wrapper.find('input[value="custom"]').setValue()
    await wrapper.find('form').trigger('submit')
    expect(wrapper.find('[role="alert"]').text()).toContain('in the future')
    expect(api.createFamilyInvite).not.toHaveBeenCalled()
    await wrapper.find('input[value="day"]').setValue()
    await wrapper.find('form').trigger('submit')
    const sent = api.createFamilyInvite.mock.calls[0][0]
    expect(sent.role).toBe('sitter')
    expect(Date.parse(sent.accessExpiresAt)).toBeGreaterThan(Date.now())
    wrapper.unmount()
  })

  it('asks which nurseries only when there are several, and never for an admin', async () => {
    const wrapper = await open({ nurseries: [{ id: 'n1', displayName: 'Nursery' }, { id: 'n2', displayName: 'Attic' }] })
    await press(wrapper, 'Invite someone')
    expect(wrapper.text()).toContain('Which nurseries?')
    await wrapper.find('input[value="admin"]').setValue()
    expect(wrapper.text()).not.toContain('Which nurseries?')
    await wrapper.find('input[value="caregiver"]').setValue()
    await wrapper.findAll('input[type="checkbox"]')[0].setValue(false)
    await wrapper.find('form').trigger('submit')
    expect(wrapper.find('[role="alert"]').text()).toContain('at least one')
    await wrapper.find('input[type="checkbox"][value="n2"]').setValue(true)
    await wrapper.find('form').trigger('submit')
    expect(api.createFamilyInvite.mock.calls[0][0].nurseryIds).toEqual(['n2'])
    wrapper.unmount()
  })

  it('offers only what the server allows', async () => {
    const admin = await open({ role: 'admin', invitableRoles: ['caregiver', 'sitter'] })
    await press(admin, 'Invite someone')
    expect(admin.find('input[value="admin"]').exists()).toBe(false)
    admin.unmount()

    const sitter = await open({ role: 'sitter', invitableRoles: [], canAddOwnDevice: false, accessExpiresAt: later })
    expect(sitter.findAll('button')).toHaveLength(0)
    expect(sitter.text()).toContain('You can watch until')
    sitter.unmount()
  })
})

describe('waiting requests and sent invitations', () => {
  it('shows who is asking, for what, and approves them', async () => {
    const wrapper = await open({ pending: [request()] })
    const card = wrapper.find('[data-testid="join-request"]')
    expect(card.text()).toContain('Grandma Sue wants to join')
    expect(card.text()).toContain('Joins as caregiver')
    expect(card.text()).toContain('Evan invited “Grandma”')
    expect(card.text()).toContain('482109')
    await press(wrapper, 'Approve')
    expect(api.decidePairing).toHaveBeenCalledWith('r1', 'approve', credential.value)
    expect(wrapper.emitted('changed')).toHaveLength(1)
    wrapper.unmount()
  })

  it('names the person another phone would be added to', async () => {
    const wrapper = await open({ pending: [request({ purpose: 'device', displayName: 'New iPad', memberName: 'Nana', label: null })] })
    expect(wrapper.find('[data-testid="join-request"]').text()).toContain('Another phone for Nana')
    wrapper.unmount()
  })

  it('gives no buttons to someone who may not decide, and does not count it for them', async () => {
    const wrapper = await open({ pending: [request({ role: 'admin', canDecide: false })] })
    expect(wrapper.find('[data-testid="join-request"]').text()).toContain('Only the owner can approve')
    expect(wrapper.findAll('[data-testid="join-request"] button')).toHaveLength(0)
    expect(useFamilyInvites().waitingCount.value).toBe(0)
    wrapper.unmount()
  })

  it('cancels after a second tap', async () => {
    const wrapper = await open({ invites: [invite()] })
    await wrapper.find('[aria-label="Cancel invitation: Grandma"]').trigger('click')
    expect(api.cancelFamilyInvite).not.toHaveBeenCalled()
    await press(wrapper, 'Yes, cancel it')
    expect(api.cancelFamilyInvite).toHaveBeenCalledWith('i1', credential.value)
    wrapper.unmount()
  })

  it.each([['active', 'Not used yet'], ['requested', 'Waiting for approval'], ['joined', 'Joined'], ['declined', 'Turned down'], ['cancelled', 'Cancelled'], ['expired', 'Expired']])(
    'names the %s state', async (status, text) => {
      const wrapper = await open({ invites: [invite({ status, canCancel: status === 'active' })] })
      expect(wrapper.find('ul[aria-label="Invitations"]').text()).toContain(text)
      wrapper.unmount()
    }
  )

  it('takes the link down once it has been used', async () => {
    const wrapper = await open()
    await press(wrapper, 'Add another phone of mine')
    expect(wrapper.find('[data-testid="invite-ready"]').exists()).toBe(true)
    api.getFamilyInvites.mockResolvedValue(response({ invites: [invite({ status: 'requested' })] }))
    await useFamilyInvites().refresh()
    await flushPromises()
    expect(wrapper.find('[data-testid="invite-ready"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('shows the server’s reason when it refuses', async () => {
    const wrapper = await open()
    api.createFamilyInvite.mockRejectedValueOnce(new MonitorApiError(429, 'Too many requests'))
    await press(wrapper, 'Add another phone of mine')
    expect(wrapper.find('[role="alert"]').text()).toContain('Try again later')
    wrapper.unmount()
  })
})
