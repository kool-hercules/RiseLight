// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const store = vi.hoisted(() => ({ items: new Map<string, unknown>(), broken: false }))
const api = vi.hoisted(() => ({ getFamilyDevices: vi.fn() }))
vi.mock('@aparajita/capacitor-secure-storage', () => ({
  KeychainAccess: { afterFirstUnlockThisDeviceOnly: 2 },
  SecureStorage: {
    setKeyPrefix: async () => undefined,
    setDefaultKeychainAccess: async () => undefined,
    get: async (key: string) => store.items.get(key) ?? null,
    set: async (key: string, value: unknown) => { store.items.set(key, value) },
    remove: async (key: string) => { if (store.broken) throw new Error('locked'); store.items.delete(key) }
  }
}))
vi.mock('../utils/monitorApi', async original => ({ ...await original<typeof import('../utils/monitorApi')>(), ...api }))

const KEY = 'riselight-monitor-credential-v1'
const nursery = { deviceId: 'n', secret: 's', role: 'monitor', monitorId: 'm', householdId: 'h', displayName: 'Room device' }
const phone = { id: 'p', displayName: 'Kitchen phone', revokedAt: null }
const router = { currentRoute: { value: { path: '/' } }, push: vi.fn(async () => undefined) }
vi.stubGlobal('useRouter', () => router)
const device = (userAgent: string) => Object.defineProperty(navigator, 'userAgent', { value: userAgent, configurable: true })

const open = async ({ on = false, locked = false } = {}) => {
  vi.resetModules()
  localStorage.clear()
  localStorage.setItem('riselight-opens-on-v1', 'light')
  localStorage.setItem('riselight-lock-default-v2', '1')
  localStorage.setItem('nightlight-settings', JSON.stringify({ version: 3, settings: { monitorEnabled: on, childLock: locked } }))
  store.items.set(KEY, nursery)
  const join = await import('../utils/joinInvite')
  const { useMonitorCredential } = await import('../composables/useMonitorCredential')
  const { useSettings } = await import('../composables/useSettings')
  const { MonitorApiError } = await import('../utils/monitorApi')
  const { default: Notice } = await import('../components/family/JoinLinkNotice.vue')
  await useMonitorCredential().load()
  useSettings()
  join.offerJoinInvite({ token: 't'.repeat(43) })
  join.joinLinkNotice.value = true
  const wrapper = mount(Notice)
  await flushPromises()
  const tap = async (name: string) => {
    await wrapper.findAll('button').find(button => button.text() === name)!.trigger('click')
    await flushPromises()
  }
  return { wrapper, tap, join, settings: useSettings().settings, MonitorApiError }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.clearAllMocks()
  store.items.clear()
  store.broken = false
  device('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)')
  api.getFamilyDevices.mockReset().mockResolvedValue({ devices: [], pending: [] })
})
afterEach(() => { vi.useRealTimers() })

describe('an invitation opened on a phone that is set up as a nursery', () => {
  it.each([false, true])('makes it a phone to watch from, and goes on with the invitation (monitor on: %s)', async on => {
    const { wrapper, tap, join, settings } = await open({ on })
    await tap('Use it to watch instead')
    expect(wrapper.text()).toContain('Stop using this phone as a nursery?')
    expect(wrapper.text()).toContain('No other phone watches it.')
    // Nothing has changed yet.
    expect(store.items.get(KEY)).toEqual(nursery)
    expect(settings.value.monitorEnabled).toBe(on)
    await tap('Stop, and watch from this phone')
    expect(store.items.has(KEY)).toBe(false)
    expect(settings.value.monitorEnabled).toBe(false)
    expect(JSON.parse(localStorage.getItem('nightlight-settings')!).settings.monitorEnabled).toBe(false)
    expect(localStorage.getItem('riselight-opens-on-v1')).toBe('rooms')
    expect(router.push).toHaveBeenCalledWith('/join/')
    expect(join.takeOfferedJoinInvite()?.token).toBe('t'.repeat(43))
    expect(wrapper.text()).toBe('')
  })

  it('names the phones that still watch it', async () => {
    api.getFamilyDevices.mockResolvedValue({ devices: [phone, { ...phone, displayName: 'Old phone', revokedAt: '2026-01-01' }], pending: [] })
    const { wrapper, tap } = await open()
    await tap('Use it to watch instead')
    expect(wrapper.text()).toContain('Still watching it: Kitchen phone. The room stays in the list there, as off.')
    expect(wrapper.text()).not.toContain('Old phone')
  })

  it('changes nothing without an answer, or after a single refusal and then none', async () => {
    const { wrapper, tap, MonitorApiError } = await open()
    api.getFamilyDevices.mockRejectedValue(new MonitorApiError(0, 'offline'))
    await tap('Use it to watch instead')
    expect(wrapper.text()).toContain('nothing has changed')
    api.getFamilyDevices.mockRejectedValueOnce(new MonitorApiError(401, 'no'))
    await tap('Use it to watch instead')
    await vi.advanceTimersByTimeAsync(5_000)
    expect(wrapper.text()).toContain('nothing has changed')
    expect(store.items.get(KEY)).toEqual(nursery)
  })

  it('also lets go of a room the server no longer lets it into', async () => {
    const { tap, MonitorApiError } = await open()
    api.getFamilyDevices.mockRejectedValue(new MonitorApiError(401, 'no'))
    await tap('Use it to watch instead')
    await vi.advanceTimersByTimeAsync(5_000)
    await tap('Stop, and watch from this phone')
    expect(store.items.has(KEY)).toBe(false)
  })

  it('stays a nursery when asked to, and then the invitation is dropped', async () => {
    const { wrapper, tap, join } = await open()
    await tap('Use it to watch instead')
    await tap('Keep it as a nursery')
    expect(wrapper.text()).toBe('')
    expect(join.offeredJoinInvite.value).toBeNull()
    expect(store.items.get(KEY)).toEqual(nursery)
  })

  it('stays one if the old setup can’t be removed', async () => {
    const { wrapper, tap, settings } = await open({ on: true })
    await tap('Use it to watch instead')
    store.broken = true
    await tap('Stop, and watch from this phone')
    expect(wrapper.text()).toContain('nothing has changed')
    expect(settings.value.monitorEnabled).toBe(true)
    expect(localStorage.getItem('riselight-opens-on-v1')).toBe('light')
    expect(router.push).not.toHaveBeenCalled()
  })

  it('never undoes a nursery that another tab has set up since', async () => {
    const { wrapper, tap } = await open()
    await tap('Use it to watch instead')
    store.items.set(KEY, { ...nursery, deviceId: 'newer' })
    await tap('Stop, and watch from this phone')
    expect(wrapper.text()).toContain('set up again in another tab')
    expect(store.items.get(KEY)).toMatchObject({ deviceId: 'newer' })
  })

  it('with the child lock on, sends to the settings behind it, and keeps the invitation for then', async () => {
    const { wrapper, tap, join } = await open({ locked: true })
    expect(wrapper.text()).toContain('hold the top-right corner')
    expect(wrapper.text()).not.toContain('Use it to watch instead')
    await tap('OK')
    expect(join.offeredJoinInvite.value).not.toBeNull()
  })

  it('goes away by itself, changing nothing', async () => {
    const { wrapper, tap } = await open()
    await tap('Use it to watch instead')
    await vi.advanceTimersByTimeAsync(120_000)
    expect(wrapper.text()).toBe('')
    expect(store.items.get(KEY)).toEqual(nursery)
  })

  it('offers nothing on an iPad', async () => {
    device('Mozilla/5.0 (iPad; CPU OS 16_0 like Mac OS X)')
    const { wrapper } = await open()
    expect(wrapper.text()).toContain('Open it on the phone you want to add')
    expect(wrapper.findAll('button')).toHaveLength(1)
  })
})
