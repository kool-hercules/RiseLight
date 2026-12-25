// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils'
import { ref } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DeviceCredential } from '../types/monitor'

const api = vi.hoisted(() => ({
  createNurseryClaim: vi.fn(), decideNurseryClaim: vi.fn(), getNurseries: vi.fn(), getNurseryClaimState: vi.fn(),
  getNurseryClaimStatus: vi.fn(), getUnfinishedNurseryClaim: vi.fn(), redeemNurseryClaim: vi.fn()
}))
vi.mock('../utils/monitorApi', async original => ({ ...await original<typeof import('../utils/monitorApi')>(), ...api }))
vi.mock('qrcode', () => ({ default: { toDataURL: async () => 'data:image/png;base64,x' } }))
// The camera sees whatever the test holds up to it.
const scanned = vi.hoisted(() => ({ payload: '' }))
vi.mock('@zxing/browser', () => ({
  BrowserQRCodeReader: class {
    decodeFromVideoDevice = async (_id: unknown, _video: unknown, found: (result: { getText: () => string }) => void) => {
      queueMicrotask(() => found({ getText: () => scanned.payload }))
      return { stop: () => undefined }
    }
  }
}))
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
const pending = { id: 'r1', nurseryName: "Leo's room", fingerprint: '123 456', replaces: false, familyName: 'The Gogels', requestedBy: 'iPhone', approvedHere: false }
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
  useNurseries().forget()
  save.mockImplementation(async value => { credential.value = value })
  credential.value = nursery
  api.getNurseryClaimState.mockResolvedValue(before)
  api.createNurseryClaim.mockResolvedValue({ claim: code, qrPayload: link, expiresAt: '', expiresInSeconds: 300 })
  api.getNurseries.mockResolvedValue(online(true))
  api.getUnfinishedNurseryClaim.mockResolvedValue({ request: null })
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

  const approve = async () => {
    await reachRequest()
    api.decideNurseryClaim.mockResolvedValue({ status: 'confirm' })
    await press(wrapper, 'Approve')
    api.getNurseryClaimState.mockResolvedValue({ ...before, pending: { ...pending, approvedHere: true } })
  }

  it('shows a code, then who is asking, and takes on its new family once the phone confirms', async () => {
    await reachRequest()
    expect(wrapper.text()).toContain('Join “The Gogels”?')
    expect(wrapper.text()).toContain('123 456')
    api.decideNurseryClaim.mockResolvedValue({ status: 'confirm' })
    api.getNurseryClaimState.mockResolvedValue({ ...before, pending: { ...pending, approvedHere: true } })
    await press(wrapper, 'Approve')
    expect(wrapper.text()).toContain('Now confirm on iPhone')
    await pass(6000)
    expect(save).not.toHaveBeenCalled()
    api.getNurseryClaimState.mockResolvedValue(after)
    await pass(2000)
    expect(save).toHaveBeenCalledWith({ ...nursery, householdId: 'theirs', monitorId: 'temp' })
    expect(wrapper.text()).toContain('This is now “Leo\'s room” in “The Gogels”')
    expect(wrapper.text()).toContain('Connected.')
  })

  it('still moves when settings were closed before the phone confirmed', async () => {
    await approve()
    wrapper.unmount()
    await pass(4000)
    api.getNurseryClaimState.mockResolvedValue(after)
    await pass(2000)
    expect(credential.value?.householdId).toBe('theirs')
  })

  it('says so when the phone turned it down', async () => {
    await approve()
    api.getNurseryClaimState.mockResolvedValue(before)
    await pass(2000)
    expect(wrapper.text()).toContain('This device was not added')
    expect(save).not.toHaveBeenCalled()
  })

  it.each([
    ['is refused', new MonitorApiError(404, 'That request is no longer waiting. Make a new code.')],
    ['gets no answer', new TypeError('Failed to fetch')]
  ])('says it joined after all when cancelling %s because the phone had just confirmed', async (_what, cause) => {
    await approve()
    api.decideNurseryClaim.mockRejectedValue(cause)
    api.getNurseryClaimState.mockResolvedValue(after)
    await press(wrapper, 'Cancel')
    expect(credential.value?.householdId).toBe('theirs')
    expect(wrapper.text()).toContain('This is now “Leo\'s room”')
    expect(wrapper.find('[role="alert"]').text()).toContain('The phone confirmed before you cancelled')
    expect(wrapper.text()).toContain("tap Remove next to Leo's room")
  })

  it('keeps the request on screen when cancelling did not get through', async () => {
    await approve()
    api.decideNurseryClaim.mockRejectedValue(new TypeError('Failed to fetch'))
    await press(wrapper, 'Cancel')
    expect(wrapper.text()).toContain('Now confirm on iPhone')
    expect(wrapper.text()).toContain('Could not turn it down')
    // Still watching, so a confirmation is not missed, and it says it came too late to cancel.
    api.getNurseryClaimState.mockResolvedValue(after)
    await pass(2000)
    expect(wrapper.text()).toContain('The phone confirmed before you cancelled')
  })

  it('says so when it joined but its camera never connected', async () => {
    await approve()
    api.getNurseries.mockResolvedValue(online(false))
    api.getNurseryClaimState.mockResolvedValue(after)
    await pass(2000)
    expect(wrapper.text()).toContain('Connecting its camera…')
    expect(wrapper.text()).not.toContain('Connected.')
    await pass(33_000)
    expect(wrapper.find('[role="alert"]').text()).toContain('nobody can watch it')
  })

  it('finds out for itself when the answer to an approval is lost', async () => {
    await reachRequest()
    api.decideNurseryClaim.mockRejectedValue(new TypeError('Failed to fetch'))
    api.getNurseryClaimState.mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValue({ ...before, pending: { ...pending, approvedHere: true } })
    await press(wrapper, 'Approve')
    expect(wrapper.text()).toContain('Checking whether the approval went through')
    await pass(2000)
    expect(wrapper.text()).toContain('Now confirm on iPhone')
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
  })

  it('checks where it is before calling a 404 on a second approval a failure', async () => {
    await reachRequest()
    api.decideNurseryClaim.mockRejectedValue(new MonitorApiError(404, 'That request is no longer waiting. Make a new code.'))
    api.getNurseryClaimState.mockResolvedValue(after)
    await press(wrapper, 'Approve')
    expect(credential.value).toMatchObject({ householdId: 'theirs', deviceId: 'ipad', secret: 's' })
    expect(wrapper.text()).toContain('This is now “Leo\'s room”')
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
  })

  it('passes the 404 on when the request really is over', async () => {
    await reachRequest()
    api.decideNurseryClaim.mockRejectedValue(new MonitorApiError(404, 'That request is no longer waiting. Make a new code.'))
    api.getNurseryClaimState.mockResolvedValue(before)
    await press(wrapper, 'Approve')
    expect(wrapper.find('[role="alert"]').text()).toContain('no longer waiting')
    expect(save).not.toHaveBeenCalled()
  })

  it('offers the approval again when it really did not go through', async () => {
    await reachRequest()
    api.decideNurseryClaim.mockRejectedValue(new MonitorApiError(503, 'Service unavailable'))
    await press(wrapper, 'Approve')
    expect(wrapper.text()).toContain('did not go through')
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
    scanned.payload = link
    api.decideNurseryClaim.mockResolvedValue({ status: 'rejected' })
    wrapper = mount(NurseryAdd, { props: { credential: owner } })
    await press(wrapper, 'Add a nursery')
    await press(wrapper, "Scan the nursery's code")
  }
  /** Scanned, named and approved on the nursery: this phone has the last word. */
  const reachConfirm = async () => {
    await show()
    await wrapper.find('#nursery-name').setValue("Leo's room")
    api.redeemNurseryClaim.mockResolvedValue({ requestId: 'r1', fingerprint: '123 456', status: 'pending' })
    api.getNurseryClaimStatus.mockResolvedValue({ status: 'confirm' })
    await wrapper.find('form').trigger('submit')
    await pass(2000)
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
    expect(wrapper.find('[data-testid="nursery-confirm"]').exists()).toBe(false)
    api.getNurseryClaimStatus.mockResolvedValue({ status: 'confirm' })
    await pass(4000)
    // The nursery's approval alone adds nothing, however long it waits.
    expect(api.decideNurseryClaim).not.toHaveBeenCalled()
    expect(wrapper.text()).not.toContain('is in your family now')
    expect(wrapper.text()).toContain("Add Leo's room to your family?")
    expect(wrapper.text()).toContain('able to add and remove people in your family, including you')
    expect(wrapper.text()).toContain('123 456')
    api.decideNurseryClaim.mockResolvedValue({ status: 'approved', nursery: { id: 'temp', displayName: "Leo's room" } })
    api.getNurseries.mockClear()
    await press(wrapper, 'Confirm')
    expect(api.decideNurseryClaim).toHaveBeenCalledWith('r1', 'approve', owner)
    expect(wrapper.text()).toContain("Leo's room is in your family now")
    expect(api.getNurseries).toHaveBeenCalled()
  })

  it('carries on with the confirmation after the family sheet was closed or reloaded', async () => {
    await reachConfirm()
    wrapper.unmount()
    api.getUnfinishedNurseryClaim.mockResolvedValue({
      request: { id: 'r1', nurseryName: "Leo's room", fingerprint: '123 456', replaces: false, status: 'confirm' }
    })
    wrapper = mount(NurseryAdd, { props: { credential: owner } })
    await flushPromises()
    expect(api.getUnfinishedNurseryClaim).toHaveBeenLastCalledWith(owner)
    expect(wrapper.text()).toContain("Add Leo's room to your family?")
    expect(wrapper.text()).toContain('123 456')
    api.decideNurseryClaim.mockResolvedValue({ status: 'approved', nursery: { id: 'temp', displayName: "Leo's room" } })
    await press(wrapper, 'Confirm')
    expect(api.decideNurseryClaim).toHaveBeenCalledWith('r1', 'approve', owner)
    expect(wrapper.text()).toContain("Leo's room is in your family now")
  })

  it('does not take over a scan already started when the answer comes late', async () => {
    let answer: (value: unknown) => void = () => undefined
    api.getUnfinishedNurseryClaim.mockReturnValue(new Promise(resolve => { answer = resolve }))
    await show()
    answer({ request: { id: 'old', nurseryName: 'Old', fingerprint: '9', replaces: false, status: 'confirm' } })
    await flushPromises()
    expect(wrapper.find('#nursery-name').exists()).toBe(true)
  })

  it('can say no at the end, and tells the nursery', async () => {
    await reachConfirm()
    await press(wrapper, "Don't add it")
    expect(api.decideNurseryClaim.mock.calls).toEqual([['r1', 'reject', owner]])
    expect(wrapper.text()).toBe('Add a nursery')
  })

  it('says it was added, and how to shut it out, when a lost confirmation had gone through', async () => {
    await reachConfirm()
    api.decideNurseryClaim.mockRejectedValue(new TypeError('Failed to fetch'))
    api.getNurseryClaimStatus.mockRejectedValue(new TypeError('Failed to fetch'))
    await press(wrapper, 'Confirm')
    api.decideNurseryClaim.mockRejectedValue(new MonitorApiError(404, 'That request is no longer waiting. Make a new code.'))
    api.getNurseryClaimStatus.mockResolvedValue({ status: 'approved' })
    await press(wrapper, "Don't add it")
    const notice = wrapper.find('[data-testid="nursery-added-anyway"]').text()
    expect(notice).toContain("Leo's room was already added")
    expect(wrapper.text()).not.toContain('No connection')
    expect(notice).toContain("tap Remove next to Leo's room")
  })

  it('stays open while it cannot tell whether the device was added', async () => {
    await reachConfirm()
    api.decideNurseryClaim.mockRejectedValue(new TypeError('Failed to fetch'))
    api.getNurseryClaimStatus.mockRejectedValue(new TypeError('Failed to fetch'))
    await press(wrapper, "Don't add it")
    expect(wrapper.find('[role="alert"]').text()).toContain('Still checking')
    api.getNurseryClaimStatus.mockResolvedValue({ status: 'approved' })
    await pass(2000)
    expect(wrapper.text()).toContain('was already added')
  })

  it('closes when the request was over anyway', async () => {
    await reachConfirm()
    api.decideNurseryClaim.mockRejectedValue(new MonitorApiError(404, 'gone'))
    api.getNurseryClaimStatus.mockResolvedValue({ status: 'expired' })
    await press(wrapper, "Don't add it")
    expect(wrapper.text()).toBe('Add a nursery')
  })

  it.each([
    ['the answer to a confirmation is lost', new TypeError('Failed to fetch')],
    ['a second confirmation gets a 404', new MonitorApiError(404, 'That request is no longer waiting. Make a new code.')]
  ])('checks what happened when %s', async (_when, cause) => {
    await reachConfirm()
    api.decideNurseryClaim.mockRejectedValue(cause)
    api.getNurseryClaimStatus.mockResolvedValue({ status: 'approved' })
    await press(wrapper, 'Confirm')
    expect(wrapper.text()).toContain("Leo's room is in your family now")
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
  })

  it('lets the phone confirm again when it did not go through, and keeps saying why', async () => {
    await reachConfirm()
    api.decideNurseryClaim.mockRejectedValue(new MonitorApiError(409, 'Remove its phones first'))
    await press(wrapper, 'Confirm')
    await pass(4000)
    expect(wrapper.find('[role="alert"]').text()).toBe('Remove its phones first')
    expect(wrapper.text()).toContain('Confirm')
    expect(wrapper.text()).not.toContain('is in your family now')
  })

  it('can replace a nursery\'s device instead', async () => {
    await show()
    await wrapper.find('select').setValue('maya')
    expect(wrapper.text()).toContain('stops being its monitor')
    api.redeemNurseryClaim.mockResolvedValue({ requestId: 'r1', fingerprint: '1', status: 'pending' })
    await wrapper.find('form').trigger('submit')
    expect(api.redeemNurseryClaim).toHaveBeenCalledWith(code, { replaceNurseryId: 'maya' }, owner)
  })

  it.each([
    [true, 'Turn the old device’s monitor off'],
    [false, "Leo's room may take up to 15 minutes to connect"]
  ])('warns when the old room could not be closed (replacing: %s)', async (replacing, warning) => {
    await reachConfirm()
    if (replacing) {
      wrapper.unmount()
      api.getUnfinishedNurseryClaim.mockResolvedValue({
        request: { id: 'r1', nurseryName: 'Maya', fingerprint: '123 456', replaces: true, status: 'confirm' }
      })
      wrapper = mount(NurseryAdd, { props: { credential: owner } })
      await flushPromises()
    }
    // Closing takes a while when it fails, and polls must not get in first.
    let answer: (value: unknown) => void = () => undefined
    api.decideNurseryClaim.mockReturnValue(new Promise(resolve => { answer = resolve }))
    await press(wrapper, 'Confirm')
    api.getNurseryClaimStatus.mockResolvedValue({ status: 'approved' })
    await pass(11_000)
    expect(wrapper.text()).not.toContain('is in your family now')
    answer({ status: 'approved', nursery: { id: 'maya', displayName: 'x' }, disconnected: false })
    await flushPromises()
    expect(wrapper.text()).toContain('is in your family now')
    expect(wrapper.find('[data-testid="nursery-still-open"]').text()).toContain(warning)
  })

  it('stops waiting for an answer that never comes, and still shows a warning that comes late', async () => {
    await reachConfirm()
    let answer: (value: unknown) => void = () => undefined
    api.decideNurseryClaim.mockReturnValue(new Promise(resolve => { answer = resolve }))
    await press(wrapper, 'Confirm')
    api.getNurseryClaimStatus.mockResolvedValue({ status: 'approved' })
    await pass(20_000)
    expect(wrapper.text()).toContain('is in your family now')
    expect(wrapper.find('[data-testid="nursery-still-open"]').exists()).toBe(false)
    answer({ status: 'approved', nursery: { id: 'temp', displayName: 'x' }, disconnected: false })
    await flushPromises()
    expect(wrapper.find('[data-testid="nursery-still-open"]').exists()).toBe(true)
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
