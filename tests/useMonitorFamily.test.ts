import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'
import { useCodeEntry } from '../composables/useCodeEntry'
import { DEVICE_NOT_FOUND } from '../types/monitor'

const api = vi.hoisted(() => {
  class MonitorApiError extends Error {
    constructor(public status: number, message: string) {
      super(message)
    }
  }
  return {
    MonitorApiError,
    revokeFamilyDevice: vi.fn(),
    removeFamilyMember: vi.fn(),
    getFamilyDevices: vi.fn(),
    bootstrapMonitor: vi.fn(),
    createPairingInvite: vi.fn(),
    decidePairing: vi.fn()
  }
})

vi.mock('../utils/monitorApi', () => api)
const NURSERY = { deviceId: 'monitor', secret: 's', role: 'monitor', monitorId: 'm', householdId: 'h', displayName: 'Nursery' }
const credential = ref<unknown>(NURSERY)
const recheck = vi.fn(async () => false)
vi.mock('../composables/useMonitorCredential', () => ({
  useMonitorCredential: () => ({
    credential,
    ready: ref(true),
    load: vi.fn(),
    recheck,
    save: vi.fn()
  })
}))

const { useMonitorFamily } = await import('../composables/useMonitorFamily')

describe('useMonitorFamily.revoke', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    api.getFamilyDevices.mockResolvedValue({ devices: [], pending: [] })
  })

  it('refreshes the list after a successful revoke', async () => {
    api.revokeFamilyDevice.mockResolvedValue({ revoked: true })
    const family = useMonitorFamily()
    await family.revoke('old')
    expect(api.getFamilyDevices).toHaveBeenCalledTimes(1)
    expect(family.error.value).toBeNull()
    expect(family.busy.value).toBe(false)
  })

  it('says when a live view may still be open, for a phone and for a person', async () => {
    const { STILL_OPEN } = await import('../composables/useMonitorFamily')
    const family = useMonitorFamily()
    api.revokeFamilyDevice.mockResolvedValue({ revoked: true, disconnected: false })
    await family.revoke('old')
    expect(family.error.value).toBe(STILL_OPEN)
    api.removeFamilyMember.mockResolvedValue({ revoked: true, disconnected: true })
    await family.removePerson('nana')
    expect(family.error.value).toBeNull()
    api.removeFamilyMember.mockResolvedValue({ revoked: true, disconnected: false })
    await family.removePerson('nana')
    expect(family.error.value).toBe(STILL_OPEN)
  })

  it('treats the server device-not-found 404 as already revoked', async () => {
    api.revokeFamilyDevice.mockRejectedValue(new api.MonitorApiError(404, DEVICE_NOT_FOUND))
    const family = useMonitorFamily()
    await family.revoke('old')
    expect(api.getFamilyDevices).toHaveBeenCalledTimes(1)
    expect(family.error.value).toBeNull()
  })

  it('surfaces any other 404 and does not refresh', async () => {
    api.revokeFamilyDevice.mockRejectedValue(new api.MonitorApiError(404, 'Monitor service unavailable'))
    const family = useMonitorFamily()
    await family.revoke('old')
    expect(api.getFamilyDevices).not.toHaveBeenCalled()
    expect(family.error.value).toBe('Monitor service unavailable')
    expect(family.busy.value).toBe(false)
  })

  it('keeps the revoke error instead of a refresh error', async () => {
    api.revokeFamilyDevice.mockRejectedValue(new TypeError('Load failed'))
    api.getFamilyDevices.mockRejectedValue(new Error('Could not load family access'))
    const family = useMonitorFamily()
    await family.revoke('old')
    expect(family.error.value).toBe('Load failed')
  })

  it('ignores a second tap while a revoke is in flight', async () => {
    let finish!: () => void
    api.revokeFamilyDevice.mockReturnValue(new Promise(resolve => { finish = () => resolve({ revoked: true }) }))
    const family = useMonitorFamily()
    const first = family.revoke('old')
    await family.revoke('old')
    finish()
    await first
    expect(api.revokeFamilyDevice).toHaveBeenCalledTimes(1)
  })
})

describe('useMonitorFamily.forget', () => {
  it('drops the family list, pending requests and invite held in memory', async () => {
    api.getFamilyDevices.mockResolvedValue({
      devices: [{ id: 'phone', displayName: 'Parent iPhone', role: 'viewer' }],
      pending: [{ id: 'req', displayName: 'Tablet', fingerprint: 'ab', createdAt: new Date().toISOString() }]
    })
    const family = useMonitorFamily()
    await family.refresh()
    expect(family.devices.value).toHaveLength(1)
    expect(family.pending.value).toHaveLength(1)

    family.forget()

    expect(family.devices.value).toEqual([])
    expect(family.pending.value).toEqual([])
    expect(family.invite.value).toBeNull()
    expect(family.inviteQr.value).toBeNull()
  })

  it('ignores a family list request that was still in flight when the device left', async () => {
    let answer!: (value: unknown) => void
    let fail!: (cause: unknown) => void
    api.getFamilyDevices.mockImplementationOnce(() => new Promise(resolve => { answer = resolve }))
    const family = useMonitorFamily()
    const pendingRefresh = family.refresh()
    family.forget()
    answer({ devices: [{ id: 'phone', displayName: 'Parent iPhone', role: 'viewer' }], pending: [] })
    await pendingRefresh
    expect(family.devices.value).toEqual([])

    api.getFamilyDevices.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject }))
    const failingRefresh = family.refresh()
    family.forget()
    fail(new Error('offline'))
    await failingRefresh
    expect(family.error.value).toBeNull()
  })
})

describe('useMonitorFamily.decide', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    api.getFamilyDevices.mockResolvedValue({ devices: [], pending: [] })
  })

  it('shows an error instead of rejecting when the decision fails', async () => {
    api.decidePairing.mockRejectedValueOnce(new Error('Request expired'))
    const family = useMonitorFamily()
    await expect(family.decide('request-1', 'approve')).resolves.toBe(false)
    expect(family.error.value).toBe('Request expired')
    expect(family.busy.value).toBe(false)
    expect(api.getFamilyDevices).not.toHaveBeenCalled()
  })

  it('sends the typed code, and shows a refusal on that card only', async () => {
    api.decidePairing.mockRejectedValueOnce(new Error('That code doesn’t match. 4 tries left.'))
    const family = useMonitorFamily()
    family.forget()
    expect(await family.decide('request-9', 'approve', '482109')).toBe(false)
    expect(api.decidePairing).toHaveBeenCalledWith('request-9', 'approve', expect.anything(), '482109')
    expect(family.error.value).toBeNull()
    expect(useCodeEntry().errorOf('request-9')).toContain('4 tries left')
    // It may have been turned down: the list says.
    expect(api.getFamilyDevices).toHaveBeenCalledTimes(1)
  })

  it("leaves another action's error and busy flag alone, and clears only its own error", async () => {
    const family = useMonitorFamily()
    api.revokeFamilyDevice.mockRejectedValueOnce(new Error('Could not remove this device'))
    await family.revoke('phone')
    expect(family.error.value).toBe('Could not remove this device')
    api.decidePairing.mockResolvedValueOnce(undefined)
    await family.decide('request-1', 'approve')
    expect(family.error.value).toBe('Could not remove this device')
    expect(family.busy.value).toBe(false)

    api.decidePairing.mockRejectedValueOnce(new Error('Request expired'))
    await family.decide('request-2', 'approve')
    expect(family.error.value).toBe('Request expired')
    api.decidePairing.mockResolvedValueOnce(undefined)
    await family.decide('request-2', 'approve')
    expect(family.error.value).toBeNull()
    expect(family.isDeciding('request-2')).toBe(false)
  })

  it("does not let one request's success clear another request's error", async () => {
    const family = useMonitorFamily()
    api.decidePairing.mockRejectedValueOnce(new Error('Request expired'))
    await family.decide('request-a', 'approve')
    api.decidePairing.mockResolvedValueOnce(undefined)
    await family.decide('request-b', 'approve')
    expect(family.error.value).toBe('Request expired')
  })

  it('drops the error of a decision that fails after the device left the family', async () => {
    const family = useMonitorFamily()
    let fail!: (cause: Error) => void
    api.decidePairing.mockReturnValueOnce(new Promise((_, reject) => { fail = reject }))
    const pending = family.decide('request-c', 'approve')
    family.forget()
    fail(new Error('Request expired'))
    await pending
    expect(family.error.value).toBeNull()
  })

  it('ignores a second tap on the same request while the first is in flight', async () => {
    let finish!: () => void
    api.decidePairing.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve }))
    const family = useMonitorFamily()
    const first = family.decide('request-1', 'approve')
    await family.decide('request-1', 'approve')
    expect(api.decidePairing).toHaveBeenCalledTimes(1)
    finish()
    await first
    expect(api.getFamilyDevices).toHaveBeenCalledTimes(1)
    expect(family.error.value).toBeNull()

    // Once settled, the same request can be decided again (e.g. after an error).
    api.decidePairing.mockResolvedValueOnce(undefined)
    await family.decide('request-1', 'reject')
    expect(api.decidePairing).toHaveBeenCalledTimes(2)
  })
})

describe('setting up a new nursery in a browser that joined a family in another tab', () => {
  it.each([['owner', 'This browser is already in a family.'], ['monitor', null]])('makes no second family (%s)', async (role, message) => {
    credential.value = null
    recheck.mockImplementationOnce(async () => { credential.value = { ...NURSERY, role }; return true })
    const family = useMonitorFamily()
    const failed = await family.initialize().then(made => { expect(made).toBe(false); return null }, (cause: Error) => cause.message)
    expect(failed).toBe(message)
    expect(family.error.value).toBe(message)
    expect(api.bootstrapMonitor).not.toHaveBeenCalled()
    credential.value = NURSERY
  })
})
