// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent } from 'vue'

const store = vi.hoisted(() => new Map<string, unknown>())
const api = vi.hoisted(() => ({ askToJoin: vi.fn(), getPairingStatus: vi.fn(), getNurseries: vi.fn() }))

vi.mock('@aparajita/capacitor-secure-storage', () => ({
  KeychainAccess: { whenUnlockedThisDeviceOnly: 1, afterFirstUnlockThisDeviceOnly: 2 },
  SecureStorage: {
    setKeyPrefix: async () => undefined,
    setSynchronize: async () => undefined,
    setDefaultKeychainAccess: async () => undefined,
    get: async (key: string) => store.get(key) ?? null,
    set: async (key: string, value: unknown) => { store.set(key, value) },
    remove: async (key: string) => store.delete(key)
  }
}))
vi.mock('../utils/monitorApi', async original => ({ ...await original<typeof import('../utils/monitorApi')>(), ...api }))

const KEY = 'riselight-pending-join-v1'
const token = 't'.repeat(43)
const accepted = {
  requestId: 'r1', fingerprint: '482109', status: 'pending', kind: 'member', inviterName: 'Evan',
  expiresAt: new Date(Date.now() + 86_400_000).toISOString()
}
const LET_IN = { familyName: '', homeNurseryId: 'm', canManage: true, nurseries: [] }
const credential = { deviceId: 'd', secret: 's', role: 'viewer', monitorId: 'm', householdId: 'h', displayName: 'Grandma' }

// The credential and pending request live in module state, so each test starts
// from fresh modules, as a fresh app launch would.
const launch = async () => {
  vi.resetModules()
  const { useJoinFamily } = await import('../composables/useJoinFamily')
  const { MonitorApiError } = await import('../utils/monitorApi')
  let join!: ReturnType<typeof useJoinFamily>
  const wrapper = mount(defineComponent({ setup: () => { join = useJoinFamily(); return () => null } }))
  return { join, wrapper, MonitorApiError }
}

beforeEach(() => {
  store.clear()
  vi.clearAllMocks()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] })
  api.askToJoin.mockResolvedValue(accepted)
  api.getPairingStatus.mockResolvedValue({ status: 'pending' })
  api.getNurseries.mockReset().mockResolvedValue(LET_IN)
})
afterEach(() => { vi.useRealTimers() })

describe('joining a family', () => {
  it('asks, waits, and stores the credential once approved', async () => {
    const { join, wrapper } = await launch()
    await join.start({ token })
    expect(join.step.value).toBe('ready')
    expect(api.askToJoin).not.toHaveBeenCalled()

    await join.ask('Grandma')
    expect(join.step.value).toBe('waiting')
    const secret = api.askToJoin.mock.calls[0][2]
    expect(store.get(KEY)).toMatchObject({ requestId: 'r1', secret, inviterName: 'Evan' })
    // The spent invitation is not kept anywhere.
    expect(JSON.stringify([...store])).not.toContain(token)

    api.getPairingStatus.mockResolvedValue({ status: 'approved', credential })
    await vi.advanceTimersByTimeAsync(6_000)
    await flushPromises()
    expect(api.getPairingStatus).toHaveBeenLastCalledWith('r1', secret)
    expect(join.step.value).toBe('joined')
    expect(store.has(KEY)).toBe(false)
    expect(store.get('riselight-monitor-credential-v1')).toMatchObject({ deviceId: 'd' })
    wrapper.unmount()
  })

  it('picks up a waiting request after the app was closed, without a link', async () => {
    const first = await launch()
    await first.join.start({ token })
    await first.join.ask('Grandma')
    first.wrapper.unmount()

    const { join, wrapper } = await launch()
    await join.start(null)
    expect(join.step.value).toBe('waiting')
    expect(join.request.value?.fingerprint).toBe('482109')
    wrapper.unmount()
  })

  it('retries with the same secret after a lost answer, so the invitation still works', async () => {
    const { join, wrapper, MonitorApiError } = await launch()
    await join.start({ token })
    api.askToJoin.mockRejectedValueOnce(new MonitorApiError(0, 'offline'))
    await join.ask('Grandma')
    expect(join.step.value).toBe('ready')
    expect(join.error.value).toContain('Check your connection')
    await join.ask('Grandma')
    expect(api.askToJoin.mock.calls[1][2]).toBe(api.askToJoin.mock.calls[0][2])
    expect(join.step.value).toBe('waiting')
    wrapper.unmount()
  })

  it.each(['expired', 'used', 'cancelled', 'unavailable', 'unknown'] as const)('explains an invitation that is %s', async reason => {
    const { join, wrapper, MonitorApiError } = await launch()
    await join.start({ token })
    api.askToJoin.mockRejectedValueOnce(new MonitorApiError(410, 'gone', reason))
    await join.ask('Grandma')
    expect(join.step.value).toBe('problem')
    expect(join.problem.value).toBe(reason)
    wrapper.unmount()
  })

  it.each([
    [{ status: 'rejected' }, 'declined'],
    [{ status: 'rejected', cancelled: true }, 'cancelled'],
    [{ status: 'pending', expired: true }, 'unanswered']
  ])('ends the wait on %o', async (answer, problem) => {
    const { join, wrapper } = await launch()
    await join.start({ token })
    await join.ask('Grandma')
    api.getPairingStatus.mockResolvedValue(answer)
    await vi.advanceTimersByTimeAsync(6_000)
    expect(join.problem.value).toBe(problem)
    expect(store.has(KEY)).toBe(false)
    wrapper.unmount()
  })

  it('points to the link when codes are blocked for everyone, keeping the invitation', async () => {
    const { join, wrapper, MonitorApiError } = await launch()
    await join.start({ code: '7K2M9QXDPA' })
    api.askToJoin.mockRejectedValueOnce(new MonitorApiError(429, 'Open the invitation link instead', 'use_link'))
    await join.ask('Grandma')
    expect(join.step.value).toBe('ready')
    expect(join.error.value).toBe('Open the invitation link instead')
    wrapper.unmount()
  })

  it('keeps waiting through an outage', async () => {
    const { join, wrapper, MonitorApiError } = await launch()
    await join.start({ token })
    await join.ask('Grandma')
    api.getPairingStatus.mockRejectedValueOnce(new MonitorApiError(503, 'down'))
    await vi.advanceTimersByTimeAsync(6_000)
    expect(join.step.value).toBe('waiting')
    expect(join.error.value).toContain('Still trying')
    await vi.advanceTimersByTimeAsync(6_000)
    expect(join.error.value).toBeNull()
    expect(store.has(KEY)).toBe(true)
    wrapper.unmount()
  })

  it('ignores an approval that arrives after they stopped waiting', async () => {
    const { join, wrapper } = await launch()
    await join.start({ token })
    await join.ask('Grandma')
    let answer!: (value: unknown) => void
    api.getPairingStatus.mockReturnValueOnce(new Promise(resolve => { answer = resolve }))
    await vi.advanceTimersByTimeAsync(6_000)
    await join.giveUp()
    answer({ status: 'approved', credential })
    await flushPromises()
    expect(join.step.value).toBe('enter')
    expect(store.size).toBe(0)
    wrapper.unmount()
  })

  it.each([['viewer', 'member'], ['owner', 'member'], ['monitor', 'nursery']])('never spends an invitation on a device that is already a %s', async (role, step) => {
    store.set('riselight-monitor-credential-v1', { ...credential, role })
    const { join, wrapper } = await launch()
    await join.start({ token })
    expect(join.step.value).toBe(step)
    await join.ask('Grandma')
    expect(api.askToJoin).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  describe('on a phone whose link has ended', () => {
    const open = async (answer: (MonitorApiError: new (status: number, message: string) => Error) => void) => {
      store.set('riselight-monitor-credential-v1', { ...credential, deviceId: 'ended', role: 'owner' })
      const launched = await launch()
      answer(launched.MonitorApiError as never)
      const started = launched.join.start({ token })
      await vi.advanceTimersByTimeAsync(6_000)
      await started
      return launched
    }

    /** Asks, and gives the server the time to refuse twice. */
    const askSlowly = async (join: Awaited<ReturnType<typeof launch>>['join']) => {
      const asked = join.ask('Phone')
      await vi.advanceTimersByTimeAsync(5_500)
      await asked
    }

    it('takes the invitation, and the new link replaces the ended one', async () => {
      const { join, wrapper } = await open(E => api.getNurseries.mockRejectedValue(new E(401, 'no')))
      expect(join.step.value).toBe('ready')
      // Not given up before they ask.
      expect(store.get('riselight-monitor-credential-v1')).toMatchObject({ deviceId: 'ended' })
      await askSlowly(join)
      expect(store.has('riselight-monitor-credential-v1')).toBe(false)
      api.getPairingStatus.mockResolvedValue({ status: 'approved', credential })
      await vi.advanceTimersByTimeAsync(6_000)
      await flushPromises()
      expect(join.step.value).toBe('joined')
      expect(store.get('riselight-monitor-credential-v1')).toMatchObject({ deviceId: 'd' })
      wrapper.unmount()
    })

    it('keeps the link while the server does not say that it ended, or takes it back', async () => {
      for (const [answer, step] of [
        [(E: new (status: number, message: string) => Error) => api.getNurseries.mockRejectedValue(new E(503, 'down')), 'unchecked'],
        [(E: new (status: number, message: string) => Error) => api.getNurseries.mockReset().mockResolvedValue(LET_IN).mockRejectedValueOnce(new E(401, 'no')), 'member']
      ] as const) {
        const { join, wrapper } = await open(answer)
        expect(join.step.value).toBe(step)
        await join.ask('Phone')
        expect(api.askToJoin).not.toHaveBeenCalled()
        expect(store.get('riselight-monitor-credential-v1')).toMatchObject({ deviceId: 'ended' })
        wrapper.unmount()
      }
    })

    it('asks the server again when they ask to join, and keeps a link that was let in meanwhile', async () => {
      const { join, wrapper } = await open(E => api.getNurseries.mockRejectedValue(new E(401, 'no')))
      expect(join.step.value).toBe('ready')
      api.getNurseries.mockReset().mockResolvedValue(LET_IN)
      await join.ask('Phone')
      expect(join.step.value).toBe('member')
      expect(api.askToJoin).not.toHaveBeenCalled()
      expect(store.get('riselight-monitor-credential-v1')).toMatchObject({ deviceId: 'ended' })
      wrapper.unmount()
    })

    it('changes nothing if there is no answer when they ask to join, and can be asked again', async () => {
      const { join, wrapper, MonitorApiError } = await open(E => api.getNurseries.mockRejectedValue(new E(401, 'no')))
      api.getNurseries.mockRejectedValue(new MonitorApiError(503, 'down'))
      await join.ask('Phone')
      expect(join.error.value).toContain('nothing has changed')
      expect(api.askToJoin).not.toHaveBeenCalled()
      expect(store.get('riselight-monitor-credential-v1')).toMatchObject({ deviceId: 'ended' })
      api.getNurseries.mockRejectedValue(new MonitorApiError(401, 'no'))
      await askSlowly(join)
      expect(join.step.value).toBe('waiting')
      wrapper.unmount()
    })

    it('keeps a link that was let in meanwhile, though one stray refusal comes when they ask', async () => {
      const { join, wrapper, MonitorApiError } = await open(E => api.getNurseries.mockRejectedValue(new E(401, 'no')))
      expect(join.step.value).toBe('ready')
      api.getNurseries.mockReset().mockResolvedValue(LET_IN).mockRejectedValueOnce(new MonitorApiError(401, 'no'))
      await askSlowly(join)
      expect(join.step.value).toBe('member')
      expect(api.askToJoin).not.toHaveBeenCalled()
      expect(store.get('riselight-monitor-credential-v1')).toMatchObject({ deviceId: 'ended' })
      wrapper.unmount()
    })

    it('says after a while that it could not check, and a late answer still counts', async () => {
      store.set('riselight-monitor-credential-v1', { ...credential, role: 'owner' })
      const { join, wrapper } = await launch()
      let answer!: (list: typeof LET_IN) => void
      api.getNurseries.mockReturnValue(new Promise(resolve => { answer = resolve }))
      const started = join.start({ token })
      await flushPromises()
      expect(join.step.value).toBe('checking')
      await vi.advanceTimersByTimeAsync(16_000)
      expect(join.step.value).toBe('unchecked')
      // The same check goes on.
      const again = join.tryAgain()
      await flushPromises()
      expect(join.step.value).toBe('checking')
      expect(api.getNurseries).toHaveBeenCalledTimes(1)
      answer(LET_IN)
      await Promise.all([started, again])
      expect(join.step.value).toBe('member')
      wrapper.unmount()
    })
  })

  const elsewhere = { ...credential, deviceId: 'other', householdId: 'first-family' }

  it('does not spend the invitation once another tab has joined a family', async () => {
    const { join, wrapper } = await launch()
    await join.start({ token })
    store.set('riselight-monitor-credential-v1', elsewhere)
    await join.ask('Grandma')
    expect(api.askToJoin).not.toHaveBeenCalled()
    expect(join.step.value).toBe('member')
    expect(join.tooLate.value).toBe(false)
    wrapper.unmount()
  })

  it('keeps the family another tab joined while this one waited', async () => {
    const { join, wrapper } = await launch()
    await join.start({ token })
    await join.ask('Grandma')
    store.set('riselight-monitor-credential-v1', elsewhere)
    api.getPairingStatus.mockResolvedValue({ status: 'approved', credential })
    await vi.advanceTimersByTimeAsync(6_000)
    await flushPromises()
    expect(join.step.value).toBe('member')
    expect(join.tooLate.value).toBe(true)
    expect(store.get('riselight-monitor-credential-v1')).toEqual(elsewhere)
    expect(store.has(KEY)).toBe(false)
    wrapper.unmount()
  })
})
