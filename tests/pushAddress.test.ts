import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const phone = vi.hoisted(() => ({ platform: 'ios', receive: 'granted', answer: null as null | [string, object], listeners: new Map<string, (event: object) => void>() }))
const plugin = vi.hoisted(() => ({ requestPermissions: vi.fn(), checkPermissions: vi.fn(), register: vi.fn(), addListener: vi.fn() }))
vi.mock('@capacitor/core', () => ({ Capacitor: { getPlatform: () => phone.platform } }))
vi.mock('@capacitor/push-notifications', () => ({ PushNotifications: plugin }))

const local = vi.hoisted(() => ({ removeAllDeliveredNotifications: vi.fn(async () => undefined) }))
vi.mock('@capacitor/local-notifications', () => ({ LocalNotifications: local }))

import { clearDeliveredAlerts, pushAddress, showsAlerts } from '../utils/pushAddress'

beforeEach(() => {
  vi.useFakeTimers()
  vi.clearAllMocks()
  phone.listeners.clear()
  Object.assign(phone, { platform: 'ios', receive: 'granted', answer: ['registration', { value: 'ABCDEF01' }] })
  plugin.requestPermissions.mockImplementation(async () => ({ receive: phone.receive }))
  plugin.checkPermissions.mockImplementation(async () => ({ receive: phone.receive }))
  plugin.addListener.mockImplementation(async (name: string, listener: (event: object) => void) => {
    phone.listeners.set(name, listener)
    return { remove: async () => { phone.listeners.delete(name) } }
  })
  plugin.register.mockImplementation(async () => { if (phone.answer) phone.listeners.get(phone.answer[0])!(phone.answer[1]) })
})
afterEach(() => vi.useRealTimers())

const settle = async () => { await vi.advanceTimersByTimeAsync(0) }

it('gives the address Apple has for this phone, with its kind', async () => {
  expect(await pushAddress(true)).toEqual({ kind: 'apple', address: 'abcdef01' })
  expect(plugin.checkPermissions).not.toHaveBeenCalled()
  await settle()
  expect(phone.listeners.size).toBe(0)
})

it('puts no question on the screen unless it may', async () => {
  phone.receive = 'prompt'
  expect(await pushAddress(false)).toBe('refused')
  expect(plugin.requestPermissions).not.toHaveBeenCalled()
  expect(plugin.register).not.toHaveBeenCalled()
})

it('says that permission was refused, and asks Apple for nothing', async () => {
  phone.receive = 'denied'
  expect(await pushAddress(true)).toBe('refused')
  expect(plugin.register).not.toHaveBeenCalled()
})

it.each<[string, () => void]>([
  ['Apple can’t be reached', () => { phone.answer = ['registrationError', { error: 'no' }] }],
  ['there is no answer', () => { phone.answer = null }],
  ['the plugin fails', () => { plugin.register.mockRejectedValue(new Error('no')) }]
])('gives nothing when %s, and stops listening', async (_why, breaks) => {
  breaks()
  const asked = pushAddress(true)
  await vi.waitFor(() => expect(plugin.register).toHaveBeenCalled())
  await vi.advanceTimersByTimeAsync(15_000)
  expect(await asked).toBeNull()
  await settle()
  expect(phone.listeners.size).toBe(0)
})

it.each(['web', 'android'])('is nothing for %s', async platform => {
  phone.platform = platform
  expect(await pushAddress(true)).toBeNull()
  expect(plugin.requestPermissions).not.toHaveBeenCalled()
})

it.each([['granted', true], ['denied', false], ['prompt', false]])('knows by itself whether alerts are shown: %s', async (receive, shown) => {
  phone.receive = receive
  expect(await showsAlerts()).toBe(shown)
  expect(plugin.requestPermissions).not.toHaveBeenCalled()
  expect(plugin.register).not.toHaveBeenCalled()
})

it('takes delivered alerts off the lock screen without asking Apple for anything, and never fails', async () => {
  await clearDeliveredAlerts()
  expect(local.removeAllDeliveredNotifications).toHaveBeenCalledTimes(1)
  expect(plugin.register).not.toHaveBeenCalled()
  local.removeAllDeliveredNotifications.mockRejectedValueOnce(new Error('no'))
  await expect(clearDeliveredAlerts()).resolves.toBeUndefined()
})
