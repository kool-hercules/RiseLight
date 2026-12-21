// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h, ref } from 'vue'
import { mount } from '@vue/test-utils'

const api = vi.hoisted(() => ({
  createPairingInvite: vi.fn(),
  getFamilyDevices: vi.fn(),
  bootstrapMonitor: vi.fn(),
  decidePairing: vi.fn(),
  revokeFamilyDevice: vi.fn(),
  MonitorApiError: class extends Error {}
}))

vi.mock('../utils/monitorApi', () => api)
vi.mock('../composables/useMonitorCredential', () => ({
  useMonitorCredential: () => ({
    credential: ref({ deviceId: 'monitor', secret: 's', role: 'monitor', monitorId: 'm', householdId: 'h', displayName: 'Nursery' }),
    ready: ref(true),
    load: vi.fn(),
    save: vi.fn()
  })
}))
vi.mock('qrcode', () => ({
  default: { toDataURL: vi.fn(async (payload: string) => `data:image/png;qr=${payload}`) }
}))

const FIVE_MINUTES = 5 * 60_000
const NOW = new Date('2026-12-20T20:00:00Z').getTime()

const invite = (n: number, createdAt = Date.now()) => ({
  invite: `code-${n}`,
  qrPayload: `https://riselight.test/monitor/?invite=${n}`,
  expiresAt: new Date(createdAt + FIVE_MINUTES).toISOString()
})

// The composable keeps module-level state and a ticker tied to mounted
// components, so each test gets a fresh module and a mounted probe.
const setup = async () => {
  vi.resetModules()
  const { useMonitorFamily } = await import('../composables/useMonitorFamily')
  let family!: ReturnType<typeof useMonitorFamily>
  const wrapper = mount(defineComponent({
    setup() {
      family = useMonitorFamily()
      return () => h('div')
    }
  }))
  return { family, wrapper }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
  vi.clearAllMocks()
  api.getFamilyDevices.mockResolvedValue({ devices: [], pending: [] })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('invite QR freshness', () => {
  it('a failed makeInvite clears the old QR and shows the error', async () => {
    const { family, wrapper } = await setup()
    api.createPairingInvite.mockResolvedValueOnce(invite(1))
    await family.makeInvite()
    expect(family.inviteQr.value).toContain('invite=1')

    api.createPairingInvite.mockRejectedValueOnce(new Error('Invitation service unavailable'))
    await family.makeInvite()
    expect(family.inviteQr.value).toBeNull()
    expect(family.invite.value).toBeNull()
    expect(family.error.value).toBe('Invitation service unavailable')
    wrapper.unmount()
  })

  it('clears the old QR before the new request resolves', async () => {
    const { family, wrapper } = await setup()
    api.createPairingInvite.mockResolvedValueOnce(invite(1))
    await family.makeInvite()

    let finish!: (value: ReturnType<typeof invite>) => void
    api.createPairingInvite.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    const pending = family.makeInvite()
    expect(family.inviteQr.value).toBeNull()
    finish(invite(2))
    await pending
    expect(family.inviteQr.value).toContain('invite=2')
    wrapper.unmount()
  })

  it('counts down, hides the QR at expiry, and New code makes a new one', async () => {
    const { family, wrapper } = await setup()
    api.createPairingInvite.mockResolvedValueOnce(invite(1))
    await family.makeInvite()
    expect(family.inviteCountdown.value).toBe('5:00')
    expect(family.inviteExpired.value).toBe(false)

    vi.advanceTimersByTime(61_000)
    expect(family.inviteCountdown.value).toBe('3:59')

    vi.advanceTimersByTime(FIVE_MINUTES - 61_000 - 1_000)
    expect(family.inviteSecondsLeft.value).toBe(1)
    expect(family.inviteExpired.value).toBe(false)
    vi.advanceTimersByTime(1_000)
    expect(family.inviteExpired.value).toBe(true)
    expect(family.inviteCountdown.value).toBe('0:00')
    // The view hides the QR while expired; the ticker has stopped.
    expect(vi.getTimerCount()).toBe(0)

    api.createPairingInvite.mockResolvedValueOnce(invite(2, Date.now()))
    await family.makeInvite()
    expect(family.inviteExpired.value).toBe(false)
    expect(family.inviteQr.value).toContain('invite=2')
    expect(family.inviteCountdown.value).toBe('5:00')
    wrapper.unmount()
  })

  it('runs the ticker only while an invite exists, and cleans it up on unmount', async () => {
    const { family, wrapper } = await setup()
    expect(vi.getTimerCount()).toBe(0)
    api.createPairingInvite.mockResolvedValueOnce(invite(1))
    await family.makeInvite()
    expect(vi.getTimerCount()).toBe(1)
    wrapper.unmount()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('a pending request newer than the invite clears the QR', async () => {
    const { family, wrapper } = await setup()
    api.createPairingInvite.mockResolvedValueOnce(invite(1))
    await family.makeInvite()
    expect(family.inviteQr.value).not.toBeNull()

    vi.advanceTimersByTime(30_000)
    api.getFamilyDevices.mockResolvedValueOnce({
      devices: [],
      pending: [{ id: 'r1', displayName: 'Mom iPhone', fingerprint: 'ABCD', status: 'pending', createdAt: new Date().toISOString() }]
    })
    await family.refresh()
    expect(family.inviteQr.value).toBeNull()
    expect(family.invite.value).toBeNull()
    expect(family.inviteExpired.value).toBe(false)
    expect(family.pending.value).toHaveLength(1)
    expect(vi.getTimerCount()).toBe(0)
    wrapper.unmount()
  })

  it('keeps the QR when the only pending request predates it', async () => {
    const { family, wrapper } = await setup()
    api.createPairingInvite.mockResolvedValueOnce(invite(1))
    await family.makeInvite()
    api.getFamilyDevices.mockResolvedValueOnce({
      devices: [],
      pending: [{ id: 'old', displayName: 'Earlier request', fingerprint: 'WXYZ', status: 'pending', createdAt: new Date(NOW - 60_000).toISOString() }]
    })
    await family.refresh()
    expect(family.inviteQr.value).toContain('invite=1')
    wrapper.unmount()
  })
})
