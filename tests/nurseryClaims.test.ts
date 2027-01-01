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
const scanned = vi.hoisted(() => ({ payload: '', refused: null as Error | null }))
vi.mock('@zxing/browser', () => ({
  BrowserQRCodeReader: class {
    decodeFromVideoDevice = async (_id: unknown, _video: unknown, found: (result: { getText: () => string }) => void) => {
      if (scanned.refused) throw scanned.refused
      queueMicrotask(() => found({ getText: () => scanned.payload }))
      return { stop: () => undefined }
    }
  }
}))
const nursery: DeviceCredential = { deviceId: 'ipad', secret: 's', role: 'monitor', monitorId: 'temp', householdId: 'own', displayName: 'Nursery device' }
const credential = ref<DeviceCredential | null>(null)
const save = vi.fn(async (value: DeviceCredential) => { credential.value = value })
vi.mock('../composables/useMonitorCredential', () => ({ useMonitorCredential: () => ({ credential, save }) }))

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
  scanned.refused = null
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

describe('a parent\'s phone adding a nursery', () => {
  const owner: DeviceCredential = { ...nursery, deviceId: 'phone', role: 'owner', householdId: 'theirs', monitorId: 'maya' }
  const maya = { id: 'maya', displayName: 'Maya', online: true as boolean | null, capture: 'ready', lastSeenAt: null }
  const blue = { ...maya, id: 'blue', displayName: 'Blue room', online: false, capture: null }
  const family = (...nurseries: object[]) => ({ familyName: 'The Gogels', homeNurseryId: 'maya', canManage: true, nurseries })
  const asked = { requestId: 'r1', fingerprint: '123 456', status: 'pending' }
  const title = () => wrapper.find('h3').text()
  const show = async (list = family(maya, blue), payload = link) => {
    api.getNurseries.mockResolvedValue(list)
    scanned.payload = payload
    api.decideNurseryClaim.mockResolvedValue({ status: 'rejected' })
    wrapper = mount(NurseryAdd, { props: { credential: owner } })
    await press(wrapper, 'Scan an iPad’s code')
  }
  const nameNew = async (name = "Leo's room") => {
    await press(wrapper, 'A new roomYou name it next')
    await wrapper.find('#nursery-name').setValue(name)
    await wrapper.find('form').trigger('submit')
    await flushPromises()
  }
  /** Scanned, named and approved on the nursery: this phone has the last word. */
  const reachConfirm = async () => {
    await show()
    api.redeemNurseryClaim.mockResolvedValue(asked)
    api.getNurseryClaimStatus.mockResolvedValue({ status: 'confirm' })
    await nameNew()
    await pass(2000)
  }

  it('chooses no room by itself: those that are off come first, then a new one, then the working ones', async () => {
    await show()
    expect(title()).toBe('Which room is this iPad in?')
    expect(wrapper.findAll('.add__room').map(item => item.text())).toEqual(['Blue roomOff', 'A new roomYou name it next', 'MayaReady'])
    expect(api.redeemNurseryClaim).not.toHaveBeenCalled()
  })

  it('gives a room that is off its new iPad after one tap', async () => {
    await show()
    api.redeemNurseryClaim.mockResolvedValue(asked)
    api.getNurseryClaimStatus.mockResolvedValue({ status: 'confirm' })
    await press(wrapper, 'Blue roomOff')
    expect(api.redeemNurseryClaim).toHaveBeenCalledWith(code, { replaceNurseryId: 'blue' }, owner)
    await pass(2000)
    expect(title()).toBe('Use this iPad for Blue room?')
    expect(wrapper.text()).toContain('It replaces the device set up there before. It can let in phones now, and remove people, including you, once it has been here for 7 days.')
    api.decideNurseryClaim.mockResolvedValue({ status: 'approved', nursery: { id: 'blue', displayName: 'Blue room' } })
    await press(wrapper, 'Confirm')
    // Moved is not yet connected.
    expect(title()).toBe('Blue room has its new iPad')
    api.getNurseries.mockResolvedValue(family(maya, { ...blue, online: true }))
    await pass(6000)
    expect(title()).toBe('Blue room is back')
    await press(wrapper, 'See Blue room')
    expect(wrapper.emitted('see')).toEqual([[{ id: 'blue', displayName: 'Blue room' }]])
  })

  it.each([
    ['works', maya, 'MayaReady', 'Maya is working now'],
    ['can’t be checked', { ...maya, online: null }, 'MayaCan’t check right now', 'Maya may be working now'],
  ])('asks once more before replacing a room that %s', async (_what, item, row, question) => {
    await show(family(item, blue))
    await press(wrapper, row)
    expect(title()).toBe(question)
    expect(wrapper.text()).toContain('nobody could watch through it')
    expect(api.redeemNurseryClaim).not.toHaveBeenCalled()
    await press(wrapper, 'Choose another room')
    expect(title()).toBe('Which room is this iPad in?')
    await press(wrapper, row)
    api.redeemNurseryClaim.mockResolvedValue(asked)
    await press(wrapper, 'Replace its iPad')
    expect(api.redeemNurseryClaim).toHaveBeenCalledWith(code, { replaceNurseryId: 'maya' }, owner)
  })

  it('notices a room that came on while choosing', async () => {
    await show()
    api.getNurseries.mockResolvedValue(family(maya, { ...blue, online: true, capture: 'ready' }))
    await pass(20_000)
    await press(wrapper, 'Blue roomReady')
    expect(title()).toBe('Blue room is working now')
  })

  it('remembers the room when the code has run out, but not what no longer holds', async () => {
    await show()
    api.redeemNurseryClaim.mockRejectedValueOnce(new MonitorApiError(410, 'expired'))
    await press(wrapper, 'Blue roomOff')
    expect(title()).toBe('That code ran out')
    api.redeemNurseryClaim.mockResolvedValue(asked)
    const fresh = 'd'.repeat(43)
    scanned.payload = `https://riselight.test/monitor/?claim=${fresh}`
    api.getNurseries.mockResolvedValue(family(maya, { ...blue, online: true, capture: 'ready' }))
    await press(wrapper, 'Scan the new code')
    // On again meanwhile: it asks before stopping it.
    expect(title()).toBe('Blue room is working now')
    await press(wrapper, 'Replace its iPad')
    expect(api.redeemNurseryClaim).toHaveBeenLastCalledWith(fresh, { replaceNurseryId: 'blue' }, owner)
  })

  it.each([
    ['a code for a phone', `https://riselight.test/monitor/?invite=${code}`, 'That code is for adding a phone'],
    ['an invitation', `https://riselight.test/join/#i=${code}`, 'That code is for adding a phone'],
    ['something else', 'https://example.com/menu', 'That’s not a RiseLight code']
  ])('says what was scanned: %s', async (_what, payload, said) => {
    await show(undefined, payload)
    expect(title()).toBe(said)
    scanned.payload = link
    await press(wrapper, 'Scan again')
    expect(title()).toBe('Which room is this iPad in?')
  })

  it('takes its own part of a code that also links phones', async () => {
    await show(undefined, `https://riselight.test/monitor/?invite=${'i'.repeat(43)}&claim=${code}#nursery=Fox+nursery`)
    expect(wrapper.text()).toContain('You scanned Fox nursery.')
    await press(wrapper, 'A new roomYou name it next')
    // No parent chose that name.
    expect((wrapper.find('#nursery-name').element as HTMLInputElement).value).toBe('')
    await press(wrapper, 'Choose another room')
    api.redeemNurseryClaim.mockResolvedValue(asked)
    await press(wrapper, 'Blue roomOff')
    expect(api.redeemNurseryClaim).toHaveBeenCalledWith(code, { replaceNurseryId: 'blue' }, owner)
  })

  it('says so before the camera opens when this phone may not add an iPad', async () => {
    await show({ ...family(maya), canManage: false })
    expect(title()).toBe('This phone can’t add an iPad')
    expect(wrapper.find('video').exists()).toBe(false)
    await press(wrapper, 'Back to my rooms')
    expect(wrapper.emitted('closed')).toHaveLength(1)
  })

  it('says so before the camera opens when this phone was signed out', async () => {
    api.getNurseries.mockRejectedValue(new MonitorApiError(401, 'Device authorization failed'))
    wrapper = mount(NurseryAdd, { props: { credential: owner } })
    await press(wrapper, 'Scan an iPad’s code')
    // A single refusal may be a passing fault: nothing to give the family up for.
    expect(title()).toBe('Checking this phone’s access…')
    expect(wrapper.find('video').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('signed out')
    await pass(6_000)
    expect(wrapper.text()).toContain('This phone was signed out')
    expect(wrapper.text()).not.toContain('Checking')
    await press(wrapper, 'Link this phone again')
    // Refused twice before, but the family may have let it in again since.
    await flushPromises()
    expect(wrapper.emitted('leave')).toBeUndefined()
    await pass(6_000)
    expect(wrapper.emitted('leave')).toEqual([['/link/']])
  })

  it('goes on with the scan when the server lets the phone in after all', async () => {
    api.getNurseries.mockRejectedValue(new MonitorApiError(401, 'Device authorization failed'))
    wrapper = mount(NurseryAdd, { props: { credential: owner } })
    await press(wrapper, 'Scan an iPad’s code')
    await pass(6_000)
    api.getNurseries.mockResolvedValue(family(maya))
    await press(wrapper, 'Link this phone again')
    await pass(1_000)
    expect(wrapper.emitted('leave')).toBeUndefined()
    expect(wrapper.emitted('allowed')).toHaveLength(1)
    expect(wrapper.text()).not.toContain('signed out')
  })

  it('goes on by itself after a refusal that was a passing fault', async () => {
    api.getNurseries.mockRejectedValue(new MonitorApiError(401, 'Device authorization failed'))
    scanned.payload = link
    wrapper = mount(NurseryAdd, { props: { credential: owner } })
    await press(wrapper, 'Scan an iPad’s code')
    api.getNurseries.mockResolvedValue(family(maya, blue))
    await pass(6_000)
    expect(title()).toBe('Which room is this iPad in?')
    expect(wrapper.findAll('.add__room')).toHaveLength(3)
  })

  it('keeps asking about its access while there is no answer', async () => {
    api.getNurseries.mockRejectedValue(new MonitorApiError(401, 'Device authorization failed'))
    scanned.payload = link
    wrapper = mount(NurseryAdd, { props: { credential: owner } })
    await press(wrapper, 'Scan an iPad’s code')
    api.getNurseries.mockRejectedValue(new TypeError('Failed to fetch'))
    await pass(20_000)
    expect(title()).toBe('Checking this phone’s access…')
    expect(wrapper.find('[role="alert"]').text()).toContain('Still checking')
    api.getNurseries.mockResolvedValue(family(maya, blue))
    await pass(10_000)
    expect(title()).toBe('Which room is this iPad in?')
  })

  it('keeps the scanned code through a passing refusal of the room', async () => {
    await show()
    api.redeemNurseryClaim.mockRejectedValueOnce(new MonitorApiError(401, 'Device authorization failed')).mockResolvedValue(asked)
    await press(wrapper, 'Blue roomOff')
    await pass(6_000)
    expect(title()).toBe('Which room is this iPad in?')
    await press(wrapper, 'Blue roomOff')
    expect(title()).toBe('Now look at the iPad')
    expect(api.redeemNurseryClaim).toHaveBeenLastCalledWith(code, { replaceNurseryId: 'blue' }, owner)
  })

  const lost = new TypeError('Failed to fetch')
  it('goes on with the request when only its answer was lost', async () => {
    await show()
    api.redeemNurseryClaim.mockRejectedValueOnce(lost).mockResolvedValue({ ...asked, nurseryName: 'Blue room', replaces: true })
    api.getNurseryClaimStatus.mockResolvedValue({ status: 'confirm' })
    await press(wrapper, 'Blue roomOff')
    expect(title()).toBe('Now look at the iPad')
    expect(wrapper.text()).toContain('123 456')
    expect(wrapper.text()).not.toContain('already asked')
    await pass(2000)
    expect(title()).toBe('Use this iPad for Blue room?')
    expect(wrapper.text()).toContain('It replaces the device')
  })

  it.each([
    ['the same room', 'Blue room', true, false],
    ['a new room', "Leo's room", false, true]
  ])('finds the request on the next tap, for %s, when nothing could be asked before', async (_what, nurseryName, replaces, differs) => {
    await show()
    api.redeemNurseryClaim.mockRejectedValueOnce(lost).mockRejectedValueOnce(lost).mockResolvedValue({ ...asked, nurseryName, replaces })
    if (differs) await nameNew("Leo's  room")
    else await press(wrapper, 'Blue roomOff')
    expect(wrapper.find('[role="alert"]').text()).toContain('Could not ask the iPad')
    if (differs) await press(wrapper, 'Choose another room')
    await press(wrapper, 'Blue roomOff')
    expect(title()).toBe('Now look at the iPad')
    // Never quietly another room than the one just tapped.
    expect(wrapper.text().includes(`It was already asked to be in ${nurseryName}.`)).toBe(differs)
  })

  it('says "already asked" only of the request it was about', async () => {
    await show()
    api.redeemNurseryClaim.mockResolvedValueOnce({ ...asked, nurseryName: "Leo's room", replaces: false })
    api.getNurseryClaimStatus.mockResolvedValue({ status: 'rejected' })
    await press(wrapper, 'Blue roomOff')
    expect(wrapper.text()).toContain("It was already asked to be in Leo's room.")
    await pass(2000)
    expect(title()).toBe('The iPad turned this down')
    scanned.payload = `https://riselight.test/monitor/?claim=${'d'.repeat(43)}`
    api.redeemNurseryClaim.mockResolvedValue(asked)
    await press(wrapper, 'Scan again')
    await press(wrapper, 'Blue roomOff')
    expect(title()).toBe('Now look at the iPad')
    expect(wrapper.text()).not.toContain('already asked')
  })

  it('does not take a request left over from another iPad for this one, also for the same room', async () => {
    await show()
    api.redeemNurseryClaim.mockRejectedValueOnce(lost).mockRejectedValue(new MonitorApiError(410, 'expired'))
    api.getUnfinishedNurseryClaim.mockResolvedValue({ request: { id: 'old', nurseryName: 'Blue room', fingerprint: '999 999', replaces: true, status: 'pending' } })
    await press(wrapper, 'Blue roomOff')
    expect(title()).toBe('That code ran out')
    expect(wrapper.text()).not.toContain('999 999')
  })

  it.each([
    ['', () => undefined, 1],
    [', trying again when that fails', () => api.decideNurseryClaim.mockRejectedValueOnce(lost), 2]
  ])('tells the iPad when somebody leaves while it is being asked%s', async (_what, first, times) => {
    await show()
    first()
    let answer!: (request: object) => void
    api.redeemNurseryClaim.mockReturnValue(new Promise(resolve => { answer = resolve }))
    await press(wrapper, 'Blue roomOff')
    wrapper.unmount()
    answer(asked)
    await pass(20_000)
    expect(api.decideNurseryClaim.mock.calls).toEqual(Array(times).fill(['r1', 'reject', owner]))
  })

  it('says nothing of a request from before when a new room’s name has two spaces', async () => {
    await show()
    api.redeemNurseryClaim.mockResolvedValue(asked)
    await nameNew("Leo's  room")
    expect(title()).toBe('Now look at the iPad')
    expect(wrapper.text()).not.toContain('already asked')
  })

  it('does not end a new try with the same code by what was stopped before', async () => {
    await show()
    api.redeemNurseryClaim.mockResolvedValue(asked)
    api.getNurseryClaimStatus.mockResolvedValue({ status: 'pending' })
    await press(wrapper, 'Blue roomOff')
    api.decideNurseryClaim.mockRejectedValue(lost)
    await press(wrapper, 'Stop')
    expect(api.decideNurseryClaim).toHaveBeenCalledTimes(1)
    await press(wrapper, 'Scan an iPad’s code')
    await press(wrapper, 'Blue roomOff')
    expect(title()).toBe('Now look at the iPad')
    await pass(20_000)
    expect(title()).toBe('Now look at the iPad')
    expect(api.decideNurseryClaim).toHaveBeenCalledTimes(1)
  })

  it('lets the last "stop" arrive before it asks again', async () => {
    await show()
    api.redeemNurseryClaim.mockResolvedValue(asked)
    await press(wrapper, 'Blue roomOff')
    let stopped!: () => void
    api.decideNurseryClaim.mockReturnValue(new Promise(resolve => { stopped = () => resolve({ status: 'rejected' }) }))
    await press(wrapper, 'Stop')
    await press(wrapper, 'Scan an iPad’s code')
    await press(wrapper, 'Blue roomOff')
    expect(api.redeemNurseryClaim).toHaveBeenCalledTimes(1)
    stopped()
    await pass(10)
    expect(api.redeemNurseryClaim).toHaveBeenCalledTimes(2)
  })

  it.each([401, 403, 404])('goes on waiting for the iPad after a single %s', async status => {
    await show()
    api.redeemNurseryClaim.mockResolvedValue(asked)
    api.getNurseryClaimStatus.mockRejectedValueOnce(new MonitorApiError(status, 'no')).mockResolvedValue({ status: 'confirm' })
    await press(wrapper, 'Blue roomOff')
    await pass(2_000)
    expect(title()).toBe('Now look at the iPad')
    await pass(5_000)
    expect(title()).toBe('Use this iPad for Blue room?')
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
  })

  it.each([
    [401, 'This phone was signed out'],
    [403, 'This phone can’t add an iPad'],
    [404, 'This request has ended']
  ])('says what has ended after a second %s', async (status, said) => {
    await show()
    api.redeemNurseryClaim.mockResolvedValue(asked)
    api.getNurseryClaimStatus.mockRejectedValue(new MonitorApiError(status, 'no'))
    await press(wrapper, 'Blue roomOff')
    await pass(7_100)
    expect(wrapper.text()).toContain(said)
    expect(wrapper.text()).not.toContain('Now look at the iPad')
    const looks = api.getNurseryClaimStatus.mock.calls.length
    await pass(30_000)
    expect(api.getNurseryClaimStatus).toHaveBeenCalledTimes(looks)
  })

  it('says where to allow a camera that was refused', async () => {
    scanned.refused = Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' })
    await show()
    expect(wrapper.find('[role="alert"]').text()).toContain('RiseLight isn’t allowed to use the camera.')
    scanned.refused = Object.assign(new Error('in use'), { name: 'NotReadableError' })
    await press(wrapper, 'Scan the iPad’s code')
    expect(wrapper.find('[role="alert"]').text()).toContain('Could not open the camera.')
  })

  it('offers no new room while it does not know the family’s rooms', async () => {
    api.getNurseries.mockRejectedValue(new TypeError('Failed to fetch'))
    scanned.payload = link
    wrapper = mount(NurseryAdd, { props: { credential: owner } })
    await press(wrapper, 'Scan an iPad’s code')
    expect(wrapper.text()).toContain('Your rooms could not be loaded')
    expect(wrapper.find('.add__room').exists()).toBe(false)
    api.getNurseries.mockResolvedValue(family(maya, blue))
    await press(wrapper, 'Try again')
    expect(wrapper.findAll('.add__room')).toHaveLength(3)
  })

  it('goes back to the rooms when the chosen one was removed meanwhile', async () => {
    await show()
    api.redeemNurseryClaim.mockRejectedValueOnce(new MonitorApiError(404, 'That nursery is not available to this device'))
    api.getNurseries.mockResolvedValue(family(maya))
    await press(wrapper, 'Blue roomOff')
    expect(title()).toBe('Which room is this iPad in?')
    expect(wrapper.find('[role="alert"]').text()).toContain('Blue room isn’t in your family any more')
    expect(wrapper.findAll('.add__room')).toHaveLength(2)
  })

  it('names it, shows the number to compare, and lists it once approved', async () => {
    await show()
    api.redeemNurseryClaim.mockResolvedValue(asked)
    api.getNurseryClaimStatus.mockResolvedValue({ status: 'pending' })
    await nameNew()
    expect(api.redeemNurseryClaim).toHaveBeenCalledWith(code, { displayName: "Leo's room" }, owner)
    expect(wrapper.text()).toContain('123 456')
    await pass(2000)
    expect(wrapper.find('[data-testid="nursery-confirm"]').exists()).toBe(false)
    api.getNurseryClaimStatus.mockResolvedValue({ status: 'confirm' })
    await pass(4000)
    // The nursery's approval alone adds nothing, however long it waits.
    expect(api.decideNurseryClaim).not.toHaveBeenCalled()
    expect(wrapper.text()).not.toContain('is in your family now')
    expect(wrapper.text()).toContain("Use this iPad for Leo's room?")
    expect(wrapper.text()).toContain('It can let in phones now, and remove people, including you, once it has been here for 7 days')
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
    expect(wrapper.text()).toContain("Use this iPad for Leo's room?")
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
    expect(title()).toBe('Which room is this iPad in?')
  })

  it('can say no at the end, and tells the nursery', async () => {
    await reachConfirm()
    await press(wrapper, 'Don’t use it')
    expect(api.decideNurseryClaim.mock.calls).toEqual([['r1', 'reject', owner]])
    expect(wrapper.text()).toBe('Scan an iPad’s code')
  })

  it('says it was added, and how to shut it out, when a lost confirmation had gone through', async () => {
    await reachConfirm()
    api.decideNurseryClaim.mockRejectedValue(new TypeError('Failed to fetch'))
    api.getNurseryClaimStatus.mockRejectedValue(new TypeError('Failed to fetch'))
    await press(wrapper, 'Confirm')
    api.decideNurseryClaim.mockRejectedValue(new MonitorApiError(404, 'That request is no longer waiting. Make a new code.'))
    api.getNurseryClaimStatus.mockResolvedValue({ status: 'approved' })
    await press(wrapper, 'Don’t use it')
    const notice = wrapper.find('[data-testid="nursery-added-anyway"]').text()
    expect(notice).toContain("Leo's room was already added")
    expect(wrapper.text()).not.toContain('No connection')
    expect(notice).toContain("tap Remove next to Leo's room")
  })

  it('stays open while it cannot tell whether the device was added', async () => {
    await reachConfirm()
    api.decideNurseryClaim.mockRejectedValue(new TypeError('Failed to fetch'))
    api.getNurseryClaimStatus.mockRejectedValue(new TypeError('Failed to fetch'))
    await press(wrapper, 'Don’t use it')
    expect(wrapper.find('[role="alert"]').text()).toContain('Still checking')
    api.getNurseryClaimStatus.mockResolvedValue({ status: 'approved' })
    await pass(2000)
    expect(wrapper.text()).toContain('was already added')
  })

  it('closes when the request was over anyway', async () => {
    await reachConfirm()
    api.decideNurseryClaim.mockRejectedValue(new MonitorApiError(404, 'gone'))
    api.getNurseryClaimStatus.mockResolvedValue({ status: 'expired' })
    await press(wrapper, 'Don’t use it')
    expect(wrapper.text()).toBe('Scan an iPad’s code')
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
    expect(title()).toBe(`Use this iPad for ${replacing ? 'Maya' : "Leo's room"}?`)
    answer({ status: 'approved', nursery: { id: 'maya', displayName: 'x' }, disconnected: false })
    await flushPromises()
    expect(title()).toBe(replacing ? 'Maya is back' : "Leo's room is in your family now")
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
    api.redeemNurseryClaim.mockRejectedValueOnce(new MonitorApiError(409, 'Another nursery already has that name'))
    await nameNew('Maya')
    expect(wrapper.find('#nursery-name').exists()).toBe(true)
    expect(wrapper.find('[role="alert"]').text()).toBe('Another nursery already has that name')
    api.redeemNurseryClaim.mockRejectedValueOnce(new MonitorApiError(410, 'That nursery code has expired'))
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    expect(title()).toBe('That code ran out')
  })

  it('says when the nursery turned it down, and then forgets the room', async () => {
    await show()
    api.redeemNurseryClaim.mockResolvedValue(asked)
    api.getNurseryClaimStatus.mockResolvedValue({ status: 'rejected' })
    await press(wrapper, 'Blue roomOff')
    await pass(2000)
    expect(title()).toBe('The iPad turned this down')
    await press(wrapper, 'Scan again')
    expect(title()).toBe('Which room is this iPad in?')
  })

  it('tells nursery codes and family invitations apart', () => {
    expect(parseNurseryClaim(link)).toBe(code)
    expect(parsePairingPayload(link)).toBeNull()
    expect(parseNurseryClaim(`https://riselight.test/monitor/?invite=${code}`)).toBeNull()
  })
})
