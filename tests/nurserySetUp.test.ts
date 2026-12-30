// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils'
import { computed, defineComponent, h, ref } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DeviceCredential } from '../types/monitor'
import type { CapturePermission } from '../utils/nurseryStatus'

const api = vi.hoisted(() => ({
  bootstrapMonitor: vi.fn(), createNurseryClaim: vi.fn(), createPairingInvite: vi.fn(), decideNurseryClaim: vi.fn(),
  decidePairing: vi.fn(), getFamilyDevices: vi.fn(), getNurseries: vi.fn(), getNurseryClaimState: vi.fn()
}))
vi.mock('../utils/monitorApi', async original => ({ ...await original<typeof import('../utils/monitorApi')>(), ...api }))
const shown = vi.hoisted(() => ({ codes: [] as string[] }))
vi.mock('qrcode', () => ({ default: { toDataURL: async (code: string) => { shown.codes.push(code); return 'data:image/png;base64,x' } } }))
const credential = ref<DeviceCredential | null>(null)
const save = vi.fn(async (value: DeviceCredential) => { credential.value = value })
vi.mock('../composables/useMonitorCredential', () => ({ useMonitorCredential: () => ({ credential, save, recheck: async () => credential.value !== null }) }))

import NurserySetUp from '../components/NurserySetUp.vue'
import { SET_UP_IDLE_MS, useNurserySetUp } from '../composables/useNurserySetUp'
import { useMonitorFamily } from '../composables/useMonitorFamily'
import { useNurseryIdentity } from '../composables/useNurseryIdentity'
import { MonitorApiError } from '../utils/monitorApi'
import { readCode } from '../utils/riseLightCode'

const claim = 'c'.repeat(43)
const invite = 'i'.repeat(43)
const nursery: DeviceCredential = { deviceId: 'ipad', secret: 's', role: 'monitor', monitorId: 'temp', householdId: 'own', displayName: 'Nursery device' }
const pending = { id: 'r1', nurseryName: 'Blue room', fingerprint: '482 109', replaces: false, familyName: '', requestedBy: 'Parent iPhone', approvedHere: false }
const before = { householdId: 'own', familyName: '', nursery: { id: 'temp', displayName: 'Fox nursery' }, pending: null }
const after = { householdId: 'theirs', familyName: '', nursery: { id: 'temp', displayName: 'Blue room' }, pending: null }
const online = (value: boolean) => ({ familyName: '', homeNurseryId: 'temp', canManage: false, nurseries: [{ id: 'temp', displayName: 'Blue room', online: value }] })
const ipad = { id: 'ipad', displayName: 'Nursery', role: 'monitor', revokedAt: null }
const phone = { id: 'phone', displayName: 'Parent iPhone', role: 'owner', revokedAt: null }
const wantsFamily = { id: 'p1', displayName: 'Parent iPhone', fingerprint: '730 455', status: 'pending', purpose: 'nursery_pairing', createdAt: '2027-01-11T20:00:00Z' }
const lost = new TypeError('Failed to fetch')

const enabled = ref(false)
const publisher = { capture: ref<CapturePermission>('ask'), asking: ref(false), failed: ref(false), allowCapture: vi.fn(async () => undefined) }
let wrapper: ReturnType<typeof mount>
let setUp: ReturnType<typeof useNurserySetUp>
const text = () => wrapper.text().replace(/\s+/g, ' ')
const press = async (name: string) => {
  const button = wrapper.findAll('button').find(item => item.text() === name)
  if (!button) throw new Error(`No button "${name}" in: ${text()}`)
  await button.trigger('click')
  await flushPromises()
}
const pass = async (milliseconds: number) => { await vi.advanceTimersByTimeAsync(milliseconds); await flushPromises() }
const open = async () => {
  void setUp.open()
  await pass(10)
}
const asks = (request: object | null) => api.getNurseryClaimState.mockResolvedValue({ ...before, pending: request })

beforeEach(() => {
  vi.useFakeTimers()
  vi.resetAllMocks()
  localStorage.clear()
  shown.codes = []
  credential.value = null
  enabled.value = publisher.asking.value = publisher.failed.value = false
  publisher.capture.value = 'ask'
  publisher.allowCapture.mockImplementation(async () => { publisher.capture.value = 'unsure' })
  save.mockImplementation(async value => { credential.value = value })
  api.bootstrapMonitor.mockResolvedValue({ credential: nursery, monitor: { id: 'temp', displayName: 'Fox nursery' } })
  api.getNurseryClaimState.mockResolvedValue(before)
  api.createNurseryClaim.mockResolvedValue({ claim, qrPayload: `https://riselight.test/monitor/?claim=${claim}`, expiresAt: '', expiresInSeconds: 300 })
  api.createPairingInvite.mockResolvedValue({ invite, qrPayload: `https://riselight.test/monitor/?invite=${invite}`, expiresAt: '', expiresInSeconds: 300 })
  api.getFamilyDevices.mockResolvedValue({ devices: [ipad], pending: [] })
  api.getNurseries.mockResolvedValue(online(true))
  useMonitorFamily().forget()
  useNurseryIdentity().setUnfinished(false)
  wrapper = mount(defineComponent({
    setup: () => {
      setUp = useNurserySetUp({ enabled: computed(() => enabled.value), setEnabled: value => { enabled.value = value }, publisher })
      return () => setUp.isOpen.value ? h(NurserySetUp, { setUp, asking: publisher.asking.value, failed: publisher.failed.value }) : h('p', 'light')
    }
  }))
})
afterEach(() => {
  wrapper.unmount()
  vi.useRealTimers()
})

describe('the code', () => {
  it('comes after the camera question, and is one for phones with and without a family', async () => {
    let allow!: () => void
    publisher.allowCapture.mockReturnValue(new Promise(resolve => { allow = () => { publisher.capture.value = 'unsure'; resolve(undefined) } }))
    await open()
    expect(text()).toContain('Allow the camera and microphone')
    expect(enabled.value).toBe(true)
    // Nothing is made for somebody who goes no further.
    expect(api.bootstrapMonitor).not.toHaveBeenCalled()
    allow()
    await pass(10)
    expect(text()).toContain('Scan this with the phone you watch on')
    expect(readCode(shown.codes[0])).toEqual({ claim, invite, join: null, name: null })
    // Not a nursery anybody meant to have, until a phone says so.
    expect(useNurseryIdentity().unfinished.value).toBe(true)
  })

  it('renews itself, never while the last one could still be scanned, and goes after 15 minutes', async () => {
    await open()
    await pass(296_000)
    expect(wrapper.find('img').exists()).toBe(false)
    expect(shown.codes).toHaveLength(1)
    await pass(6_000)
    expect(wrapper.find('img').exists()).toBe(true)
    expect(shown.codes).toHaveLength(2)
    await pass(SET_UP_IDLE_MS - 305_000)
    expect(setUp.isOpen.value).toBe(true)
    await pass(5_000)
    expect(text()).toBe('light')
    // Back as it was: the light doesn't warn of a monitor nobody set up.
    expect(enabled.value).toBe(false)
    const asked = api.getNurseryClaimState.mock.calls.length
    await pass(60_000)
    expect(api.getNurseryClaimState.mock.calls).toHaveLength(asked)
  })

  it('stays longer when somebody touches the screen', async () => {
    await open()
    await pass(SET_UP_IDLE_MS - 1_000)
    await wrapper.get('[role="dialog"]').trigger('pointerdown')
    await pass(SET_UP_IDLE_MS - 1_000)
    expect(setUp.isOpen.value).toBe(true)
  })

  it('does not turn down a phone that used the last one in its final seconds', async () => {
    await open()
    await pass(299_000)
    asks(pending)
    await pass(3_000)
    expect(text()).toContain('Use this iPad for Blue room?')
    expect(shown.codes).toHaveLength(1)
  })

  it('shows a request from before instead of a code that would end it', async () => {
    asks(pending)
    await open()
    expect(text()).toContain('Use this iPad for Blue room?')
    expect(api.createNurseryClaim).not.toHaveBeenCalled()
  })

  it('leaves the monitor on, and warning, where it was on before', async () => {
    enabled.value = true
    await open()
    await press('Cancel')
    expect(enabled.value).toBe(true)
  })

  it.each([
    ['the server says why', new MonitorApiError(409, 'Remove them here first'), 'Remove them here first'],
    ['nothing answers', lost, 'Could not make a code. Check the connection and try again.']
  ])('says so when there is none: %s', async (_what, cause, said) => {
    api.createNurseryClaim.mockRejectedValueOnce(cause)
    await open()
    expect(wrapper.get('[role="alert"]').text()).toBe(said)
    await press('Try again')
    expect(wrapper.find('img').exists()).toBe(true)
  })

  it('ends for a device whose access has ended, but not after one refusal', async () => {
    await open()
    api.getNurseryClaimState.mockRejectedValueOnce(new MonitorApiError(401, 'no'))
    await pass(4_500)
    expect(wrapper.find('img').exists()).toBe(true)
    api.getNurseryClaimState.mockRejectedValue(new MonitorApiError(401, 'no'))
    await pass(4_500)
    expect(text()).toContain('This device’s access has ended')
  })
})

describe('the camera', () => {
  it('says that it is blocked, and what that means, before and beside the code', async () => {
    publisher.allowCapture.mockImplementation(async () => { publisher.capture.value = 'blocked' })
    await open()
    expect(text()).toContain('The camera or microphone is blocked')
    expect(text()).toContain('Parents won’t see or hear this room until you allow it.')
    expect(api.bootstrapMonitor).not.toHaveBeenCalled()
    await press('Finish setup without it')
    expect(wrapper.find('img').exists()).toBe(true)
    expect(wrapper.get('[role="alert"]').text()).toContain('The camera or microphone is blocked.')
  })
  it('goes on once it works', async () => {
    publisher.allowCapture.mockImplementationOnce(async () => { publisher.failed.value = true })
    await open()
    expect(text()).toContain('didn’t start')
    publisher.allowCapture.mockImplementationOnce(async () => { publisher.failed.value = false; publisher.capture.value = 'ready' })
    await press('Try again')
    expect(wrapper.find('img').exists()).toBe(true)
  })
  it('waits for somebody slow to tap Allow', async () => {
    publisher.allowCapture.mockImplementation(async () => { publisher.asking.value = true })
    await open()
    expect(text()).toContain('Tap Allow in the question on this screen.')
    publisher.capture.value = 'unsure'
    publisher.asking.value = false
    await pass(10)
    expect(wrapper.find('img').exists()).toBe(true)
  })
})

describe('a phone that has a family', () => {
  const reachRequest = async () => {
    await open()
    asks(pending)
    await pass(2_100)
  }
  const approve = async () => {
    await reachRequest()
    api.decideNurseryClaim.mockResolvedValue({ status: 'confirm' })
    asks({ ...pending, approvedHere: true })
    await press('Approve')
  }

  it('takes the approval here and its own confirmation, and nothing moves before that', async () => {
    await reachRequest()
    expect(text()).toContain('Use this iPad for Blue room?')
    expect(text()).toContain('Asked by Parent iPhone')
    expect(text()).toContain('482 109')
    await approve()
    expect(text()).toContain('Now confirm on Parent iPhone')
    expect(text()).toContain('Nothing has changed yet.')
    await pass(6_000)
    expect(credential.value?.householdId).toBe('own')
    expect(useNurseryIdentity().unfinished.value).toBe(true)
    api.getNurseryClaimState.mockResolvedValue(after)
    await pass(2_100)
    expect(credential.value).toMatchObject({ householdId: 'theirs', monitorId: 'temp', deviceId: 'ipad' })
    expect(useNurseryIdentity().unfinished.value).toBe(false)
    expect(text()).toContain('Blue room is connected')
    expect(enabled.value).toBe(true)
  })

  it('still moves when the screen was left before the phone confirmed', async () => {
    await approve()
    await pass(SET_UP_IDLE_MS)
    expect(text()).toBe('light')
    expect(enabled.value).toBe(true)
    api.getNurseryClaimState.mockResolvedValue(after)
    await pass(2_100)
    expect(credential.value?.householdId).toBe('theirs')
    expect(text()).toBe('light')
  })

  it('shows the next code, and says so, when the phone turned it down', async () => {
    await approve()
    asks(null)
    await pass(2_100)
    expect(text()).toContain('That phone is no longer asking. Nothing has changed.')
    expect(wrapper.find('img').exists()).toBe(true)
    expect(credential.value?.householdId).toBe('own')
  })

  it.each([
    ['is refused', new MonitorApiError(404, 'That request is no longer waiting.')],
    ['gets no answer', lost]
  ])('says it joined after all when cancelling %s because the phone had just confirmed', async (_what, cause) => {
    await approve()
    api.decideNurseryClaim.mockRejectedValue(cause)
    api.getNurseryClaimState.mockResolvedValue(after)
    await press('Cancel')
    expect(credential.value?.householdId).toBe('theirs')
    expect(wrapper.get('[role="alert"]').text()).toContain('The phone confirmed before you cancelled')
  })

  it('keeps the request on screen when cancelling did not get through', async () => {
    await approve()
    api.decideNurseryClaim.mockRejectedValue(lost)
    await press('Cancel')
    expect(text()).toContain('Now confirm on Parent iPhone')
    expect(text()).toContain('Could not turn it down')
    api.getNurseryClaimState.mockResolvedValue(after)
    await pass(2_100)
    expect(text()).toContain('The phone confirmed before you cancelled')
  })

  it('says so when it joined but its camera never connected', async () => {
    await approve()
    api.getNurseries.mockResolvedValue(online(false))
    api.getNurseryClaimState.mockResolvedValue(after)
    await pass(2_100)
    expect(text()).toContain('Connecting Blue room…')
    await pass(33_000)
    expect(wrapper.get('[role="alert"]').text()).toContain('nobody can watch it yet')
    api.getNurseries.mockResolvedValue(online(true))
    await press('Check again')
    expect(text()).toContain('Blue room is connected')
  })

  it('finds out for itself when the answer to an approval is lost', async () => {
    await reachRequest()
    api.decideNurseryClaim.mockRejectedValue(lost)
    api.getNurseryClaimState.mockRejectedValueOnce(lost).mockResolvedValue({ ...before, pending: { ...pending, approvedHere: true } })
    await press('Approve')
    expect(text()).toContain('Checking whether the approval went through')
    await pass(2_100)
    expect(text()).toContain('Now confirm on Parent iPhone')
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
  })

  it('checks where it is before calling a 404 on a second approval a failure', async () => {
    await reachRequest()
    api.decideNurseryClaim.mockRejectedValue(new MonitorApiError(404, 'no longer waiting'))
    api.getNurseryClaimState.mockResolvedValue(after)
    await press('Approve')
    expect(credential.value?.householdId).toBe('theirs')
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
  })

  it('offers the approval again when it really did not go through', async () => {
    await reachRequest()
    api.decideNurseryClaim.mockRejectedValue(new MonitorApiError(503, 'down'))
    await press('Approve')
    expect(text()).toContain('did not go through')
    expect(text()).toContain('Use this iPad for Blue room?')
  })
})

describe('a phone without a family', () => {
  const reachRequest = async () => {
    await open()
    api.getFamilyDevices.mockResolvedValue({ devices: [ipad], pending: [wantsFamily] })
    await pass(4_100)
  }

  it('starts one only with an approval here, by the number', async () => {
    await reachRequest()
    expect(text()).toContain('Start a new family with Parent iPhone?')
    expect(text()).toContain('730 455')
    expect(useNurseryIdentity().unfinished.value).toBe(true)
    api.decidePairing.mockResolvedValue({ status: 'approved' })
    api.getFamilyDevices.mockResolvedValue({ devices: [ipad, phone], pending: [] })
    await press('Approve')
    expect(api.decidePairing.mock.calls[0].slice(0, 2)).toEqual(['p1', 'approve'])
    // The name it gave itself is nobody's choice.
    expect(text()).toContain('This room is connected')
    expect(text()).not.toContain('Fox')
    expect(useNurseryIdentity().unfinished.value).toBe(false)
  })

  it('shows the next code after a Reject', async () => {
    await reachRequest()
    api.decidePairing.mockResolvedValue({ status: 'rejected' })
    api.getFamilyDevices.mockResolvedValue({ devices: [ipad], pending: [] })
    await press('Reject')
    expect(text()).toContain('Turned down. Nothing has changed.')
    expect(wrapper.find('img').exists()).toBe(true)
    expect(useNurseryIdentity().unfinished.value).toBe(true)
  })

  it('never says that nothing changed when an approval went through with its answer lost', async () => {
    await reachRequest()
    api.decidePairing.mockRejectedValue(lost)
    api.getFamilyDevices.mockRejectedValue(lost)
    await press('Approve')
    expect(text()).toContain('Checking whether the approval went through')
    api.getFamilyDevices.mockResolvedValue({ devices: [ipad, phone], pending: [] })
    await pass(4_100)
    expect(text()).toContain('is connected')
    expect(useNurseryIdentity().unfinished.value).toBe(false)
  })

  it('keeps the monitor on when the screen was left before that was known', async () => {
    await reachRequest()
    api.decidePairing.mockRejectedValue(lost)
    api.getFamilyDevices.mockRejectedValue(lost)
    await press('Approve')
    setUp.close()
    await pass(4_100)
    expect(enabled.value).toBe(true)
    api.getFamilyDevices.mockResolvedValue({ devices: [ipad, phone], pending: [] })
    await pass(4_100)
    expect(useNurseryIdentity().unfinished.value).toBe(false)
    expect(enabled.value).toBe(true)
  })
})

it('does nothing on a parent’s phone', async () => {
  credential.value = { ...nursery, role: 'owner' }
  await open()
  expect(text()).toBe('light')
  expect(publisher.allowCapture).not.toHaveBeenCalled()
})
