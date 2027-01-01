// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest'

const store = vi.hoisted(() => new Map<string, unknown>())
const api = vi.hoisted(() => ({
  startSignIn: vi.fn(), finishSignIn: vi.fn(), connectAccount: vi.fn(), getAccount: vi.fn(), disconnectAccount: vi.fn(), getNurseries: vi.fn()
}))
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

const PENDING = 'riselight-sign-in-v1'
const linked = { deviceId: 'd1', secret: 's1', role: 'viewer', monitorId: 'm', householdId: 'h', displayName: 'Phone' }
const fresh = { ...linked, deviceId: 'd2', secret: 'mine' }
const waiting = (deviceId: string | null, startedAt = Date.now()) => ({ provider: 'google', secret: 'mine', deviceId, startedAt })
const entry = (memberId: string, name: string, accessRole: string) => ({ memberId, name, accessRole })

/** A fresh page load: the credential and what is waiting live in storage. */
const open = async (credential: unknown = null) => {
  vi.resetModules()
  const { useMonitorCredential } = await import('../composables/useMonitorCredential')
  const credentials = useMonitorCredential()
  await credentials.load()
  if (credential) await credentials.save(credential as never)
  const { useSignInReturn } = await import('../composables/useSignInReturn')
  const { useAccountSignIn } = await import('../composables/useAccountSignIn')
  const { MonitorApiError } = await import('../utils/monitorApi')
  const refusal = (status: number, reason?: string, entry?: unknown) =>
    Object.assign(new MonitorApiError(status, 'Refused', reason as never), entry ? { entry } : {})
  return { back: useSignInReturn(), signIn: useAccountSignIn(), credentials, refusal }
}

beforeEach(() => {
  store.clear()
  vi.resetAllMocks()
  api.getNurseries.mockResolvedValue({ familyName: '', homeNurseryId: 'm', canManage: false, nurseries: [] })
})

describe('leaving for the provider', () => {
  it('keeps the secret here before it leaves, and only for the provider’s own address', async () => {
    const { signIn } = await open()
    api.startSignIn.mockResolvedValueOnce({ status: 'started', url: 'https://accounts.google.com/o/oauth2/v2/auth?state=x' })
    const go = vi.fn(() => expect(store.get(PENDING)).toMatchObject({ provider: 'google', deviceId: null }))
    expect(await signIn.begin('google', false, go)).toBeNull()
    expect(go).toHaveBeenCalledOnce()

    store.delete(PENDING)
    api.startSignIn.mockResolvedValueOnce({ status: 'started', url: 'https://accounts.google.com.evil.test/' })
    await expect(signIn.begin('google', false, go)).rejects.toThrow()
    expect(go).toHaveBeenCalledOnce()
    expect(store.has(PENDING)).toBe(false)
  })

  it('goes nowhere while somebody with more access should connect first', async () => {
    const { signIn } = await open(linked)
    const people = [{ name: 'Alex', accessRole: 'owner' }]
    api.startSignIn.mockResolvedValue({ status: 'start_elsewhere', people })
    const go = vi.fn()
    expect(await signIn.begin('google', false, go)).toEqual(people)
    expect(go).not.toHaveBeenCalled()
    expect(store.has(PENDING)).toBe(false)
  })
})

describe('coming back', () => {
  it('links a browser that had no family', async () => {
    store.set(PENDING, waiting(null))
    const { back, credentials } = await open()
    api.finishSignIn.mockResolvedValue({ status: 'signed_in', credential: fresh, memberName: 'Sam' })
    expect(await back.start('#c=once')).toBe(true)
    expect(api.finishSignIn).toHaveBeenCalledWith({ deviceSecret: 'mine', completion: 'once' }, expect.any(String), undefined)
    expect(back.step.value).toBe('joined')
    expect(credentials.credential.value).toMatchObject({ deviceId: 'd2' })
    expect(store.has(PENDING)).toBe(false)
  })

  it('asks which family, then finishes with the same sign-in', async () => {
    store.set(PENDING, waiting(null))
    const { back } = await open()
    api.finishSignIn.mockResolvedValueOnce({ status: 'choose_family', families: [{ householdId: 'h', familyName: 'A', memberName: 'Sam', nurseryNames: ['Room'] }] })
    await back.start('#c=once')
    expect(back.step.value).toBe('family')
    api.finishSignIn.mockResolvedValueOnce({ status: 'signed_in', credential: fresh, memberName: 'Sam' })
    await back.chooseFamily('h')
    expect(api.finishSignIn).toHaveBeenLastCalledWith({ deviceSecret: 'mine', completion: 'once' }, expect.any(String), 'h')
    expect(back.step.value).toBe('joined')
  })

  it('gives no access where the account belongs to no family', async () => {
    store.set(PENDING, waiting(null))
    const { back, credentials } = await open()
    api.finishSignIn.mockResolvedValue({ status: 'no_family' })
    await back.start('#c=once')
    expect(back.step.value).toBe('noFamily')
    expect(credentials.credential.value).toBeNull()
  })

  it('finishes nothing that began in another browser, or that ran out here', async () => {
    const { back } = await open()
    await back.start('#c=once')
    expect(back.problem.value).toBe('elsewhere')

    store.set(PENDING, waiting(null, Date.now() - 11 * 60_000))
    const late = await open()
    await late.back.start('#c=once')
    expect(late.back.problem.value).toBe('elsewhere')
    expect(api.finishSignIn).not.toHaveBeenCalled()
  })

  it('has nothing to do without an answer from the provider', async () => {
    store.set(PENDING, waiting(null))
    const { back } = await open()
    expect(await back.start('')).toBe(false)
  })

  it.each([['cancelled', 'cancelled'], ['expired', 'expired'], ['anything', 'failed']])('says so after %s, and leaves the link alone', async (code, problem) => {
    store.set(PENDING, waiting('d1'))
    const { back, credentials } = await open(linked)
    await back.start(`#e=${code}`)
    expect(back.problem.value).toBe(problem)
    expect(credentials.credential.value).toMatchObject({ deviceId: 'd1', secret: 's1' })
  })

  it('keeps the answer through a lost connection and a reload', async () => {
    store.set(PENDING, waiting(null))
    const first = await open()
    api.finishSignIn.mockRejectedValueOnce(first.refusal(0))
    await first.back.start('#c=once')
    expect(first.back.step.value).toBe('offline')

    const second = await open()
    api.finishSignIn.mockResolvedValue({ status: 'signed_in', credential: fresh, memberName: 'Sam' })
    expect(await second.back.start('')).toBe(true)
    expect(second.back.step.value).toBe('joined')
  })

  it('never uses it for another link than the one it began with', async () => {
    store.set(PENDING, waiting(null))
    const { back } = await open(linked)
    await back.start('#c=once')
    expect(back.problem.value).toBe('changed')
    expect(api.finishSignIn).not.toHaveBeenCalled()
    expect(api.connectAccount).not.toHaveBeenCalled()
  })
})

describe('connecting a linked phone', () => {
  it('leaves its link as it was', async () => {
    store.set(PENDING, waiting('d1'))
    const { back, credentials } = await open(linked)
    api.connectAccount.mockResolvedValue({ status: 'connected' })
    await back.start('#c=once')
    expect(back.step.value).toBe('connected')
    expect(credentials.credential.value).toEqual(linked)
  })

  it('asks before one person listed twice becomes one, and takes the role the server gives', async () => {
    store.set(PENDING, waiting('d1'))
    const { back, credentials } = await open(linked)
    api.connectAccount.mockResolvedValueOnce({ status: 'confirm_merge', from: entry('a', 'Sam', 'caregiver'), into: entry('b', 'Samuel', 'owner') })
    await back.start('#c=once')
    expect(back.step.value).toBe('merge')
    expect(api.connectAccount).toHaveBeenLastCalledWith(expect.anything(), linked, undefined)
    api.connectAccount.mockResolvedValueOnce({ status: 'merged', role: 'owner', ...entry('b', 'Samuel', 'owner') })
    await back.confirmMerge()
    expect(api.connectAccount).toHaveBeenLastCalledWith(expect.anything(), linked, 'b')
    expect(back.step.value).toBe('merged')
    expect(credentials.credential.value).toEqual({ ...linked, role: 'owner' })
  })

  it('offers to move an account that sits with less access, with the same sign-in', async () => {
    store.set(PENDING, waiting('d1'))
    const { back, refusal } = await open({ ...linked, role: 'owner' })
    api.connectAccount.mockRejectedValueOnce(refusal(409, 'connected_with_less', { ...entry('b', 'Tablet', 'caregiver'), canDisconnect: true }))
    await back.start('#c=once')
    expect(back.step.value).toBe('less')
    api.disconnectAccount.mockResolvedValue({ accountDeleted: null })
    api.connectAccount.mockResolvedValueOnce({ status: 'connected' })
    await back.moveHere()
    expect(api.disconnectAccount).toHaveBeenCalledWith(expect.objectContaining({ deviceId: 'd1' }), 'b')
    expect(api.connectAccount).toHaveBeenLastCalledWith({ deviceSecret: 'mine', completion: 'once' }, expect.anything(), undefined)
    expect(back.step.value).toBe('connected')
  })

  it('says from when a new phone can, instead of that nobody answers', async () => {
    store.set(PENDING, waiting('d1'))
    const { back, refusal } = await open(linked)
    const late = () => Object.assign(refusal(409, 'too_new'), { until: '2027-01-08T20:40:00Z' })
    api.connectAccount.mockRejectedValueOnce(refusal(409, 'connected_with_less', { ...entry('b', 'Tablet', 'caregiver'), canDisconnect: true }))
    await back.start('#c=once')
    api.disconnectAccount.mockRejectedValueOnce(late())
    await back.moveHere()
    expect([back.step.value, back.problem.value, back.waitsUntil.value]).toEqual(['problem', 'too_new', '2027-01-08T20:40:00Z'])
    expect(back.busy.value).toBe(false)
    expect(store.has(PENDING)).toBe(false)

    store.set(PENDING, waiting('d1'))
    const again = await open(linked)
    api.connectAccount.mockRejectedValueOnce(Object.assign(again.refusal(409, 'too_new'), { until: '2027-01-08T20:40:00Z' }))
    await again.back.start('#c=once')
    expect(again.back.problem.value).toBe('too_new')
  })

  it('knows it worked when only the answer was lost', async () => {
    store.set(PENDING, waiting('d1'))
    const { back, refusal } = await open(linked)
    api.connectAccount.mockRejectedValue(refusal(410, 'expired'))
    api.getAccount.mockResolvedValue({ providers: ['google'], connected: { provider: 'google', since: '2026-12-31T00:00:00Z' }, devices: [] })
    await back.start('#c=once')
    expect(back.step.value).toBe('connected')
  })
})
