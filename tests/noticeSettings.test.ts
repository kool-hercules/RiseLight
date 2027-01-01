// @vitest-environment happy-dom
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({ getNoticeSettings: vi.fn(), saveNoticeSetting: vi.fn(), forgetNoticeSettings: vi.fn(), getNurseries: vi.fn() }))
vi.mock('../utils/monitorApi', async original => ({ ...await original<typeof import('../utils/monitorApi')>(), ...api }))
const push = vi.hoisted(() => ({ canHavePush: vi.fn(() => true), mayAskForPush: vi.fn(), pushAddress: vi.fn(), stopPush: vi.fn() }))
vi.mock('../utils/pushAddress', () => push)
const plugin = vi.hoisted(() => ({ allowNotifications: vi.fn(async () => undefined) }))
vi.mock('../utils/nativeMonitorAudio', () => ({ MonitorAudio: plugin }))

import NoticeSettings from '../components/monitor/NoticeSettings.vue'
import { LEAVE_LIMIT_MS, leaveNotices, noteNoticesOffered, PUSH_ADDRESS_STORAGE_KEY, refreshAddress, useNoticesOffered } from '../composables/useNoticeSettings'
import { FRESH_FOR_MS, useNurseries } from '../composables/useNurseries'
import type { DeviceCredential } from '../types/monitor'
import { MonitorApiError } from '../utils/monitorApi'

enableAutoUnmount(afterEach)

const phone: DeviceCredential = { deviceId: 'p', secret: 's', role: 'viewer', monitorId: 'a', householdId: 'h', displayName: 'Phone' }
const ADDRESS = { kind: 'apple', address: 'aa' }
const DAY = 24 * 3_600_000
const settings = (choice = 'off', reachable = false) => ({ offered: true, reachable, rooms: [{ id: 'a', choice }] })
const list = (room: object = {}) => ({ familyName: 'F', homeNurseryId: 'a', canManage: true, nurseries: [{ id: 'a', displayName: 'Blue room', online: true, capture: 'ready', ...room }] })
const sent = () => api.saveNoticeSetting.mock.calls.map(([, what]) => what)
const settle = async (ms = 0) => { await vi.advanceTimersByTimeAsync(ms); await flushPromises() }
const open = async () => {
  const sheet = mount(NoticeSettings, { props: { credential: phone } })
  await settle()
  return sheet
}
const line = (sheet: Awaited<ReturnType<typeof open>>) => sheet.get('fieldset [role="status"]').text()
const tap = async (sheet: Awaited<ReturnType<typeof open>>, at: number) => { await sheet.findAll('input')[at].trigger('change'); await settle() }

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2027-01-01T20:00:00Z') })
  vi.clearAllMocks()
  localStorage.clear()
  useNurseries().forget()
  push.canHavePush.mockReturnValue(true)
  push.pushAddress.mockResolvedValue(ADDRESS)
  push.mayAskForPush.mockResolvedValue(false)
  push.stopPush.mockReset().mockResolvedValue(undefined)
  api.getNoticeSettings.mockReset().mockResolvedValue(settings())
  api.saveNoticeSetting.mockReset().mockResolvedValue(true)
  api.forgetNoticeSettings.mockReset().mockResolvedValue(undefined)
  api.getNurseries.mockReset().mockResolvedValue(list({ notices: { hears: null, sees: null } }))
})
afterEach(() => vi.useRealTimers())

describe('the alerts sheet', () => {
  it('asks only when it is opened, and sends no address while nothing is chosen', async () => {
    const sheet = await open()
    await settle(3 * 3_600_000)
    expect(api.getNoticeSettings).toHaveBeenCalledTimes(1)
    expect(api.getNurseries).toHaveBeenCalledTimes(1)
    expect(push.pushAddress).not.toHaveBeenCalled()
    expect(sent()).toEqual([])
    expect(sheet.findAll('input').map(({ element }) => element.checked)).toEqual([true, false, false])
  })

  it('sends the address before the first choice, and looks twice how the iPad gets on', async () => {
    const sheet = await open()
    await tap(sheet, 1)
    expect(push.pushAddress.mock.calls).toEqual([[true]])
    expect(sent()).toEqual([ADDRESS, { nurseryId: 'a', choice: 'sound' }])
    expect(line(sheet)).toBe('Alerts are starting up on the iPad…')
    api.getNurseries.mockResolvedValue(list({ notices: { hears: true, sees: null } }))
    await settle(10_000)
    expect(line(sheet)).toBe('Alerts are on for sound. The iPad’s mic is on.')
    await settle(3_600_000)
    expect(api.getNurseries).toHaveBeenCalledTimes(3)
    await tap(sheet, 2)
    expect(sent().slice(2)).toEqual([{ nurseryId: 'a', choice: 'sound and movement' }])
  })

  it('says that it was a while ago, and asks again only when told to', async () => {
    api.getNoticeSettings.mockResolvedValue(settings('sound', true))
    const sheet = await open()
    await settle(FRESH_FOR_MS + 1_000)
    expect(line(sheet)).toBe('This was a while ago. Check again to see how it is now.')
    api.getNurseries.mockRejectedValueOnce(new Error('offline'))
    await sheet.get('button').trigger('click')
    await settle()
    expect(line(sheet)).toBe('Can’t check the iPad right now. Alerts may not come.')
    api.getNurseries.mockResolvedValue(list({ notices: 'off' }))
    await sheet.get('button').trigger('click')
    await settle(1_000)
    expect(line(sheet)).toBe('Off on the iPad. Turn alerts on there to get them.')
  })

  it('keeps the old choice when the new one isn’t saved', async () => {
    const sheet = await open()
    api.saveNoticeSetting.mockImplementation(async (_from: unknown, what: object) => { if ('choice' in what) throw new Error('offline'); return true })
    await tap(sheet, 1)
    expect(line(sheet)).toBe('That wasn’t saved. Try again.')
    expect(sheet.findAll('input')[0].element.checked).toBe(true)
  })

  it('leads to Settings once iOS’s question was answered, and goes on when this phone comes back allowed', async () => {
    push.pushAddress.mockResolvedValue('refused')
    const sheet = await open()
    await tap(sheet, 1)
    expect(line(sheet)).toBe('This phone can’t show alerts yet.')
    const allow = () => sheet.findAll('button').find(button => button.text() === 'Allow notifications')!
    await allow().trigger('click')
    await settle()
    expect(plugin.allowNotifications).toHaveBeenCalledTimes(1)
    push.pushAddress.mockResolvedValue(ADDRESS)
    api.getNoticeSettings.mockResolvedValue(settings('sound'))
    document.dispatchEvent(new Event('visibilitychange'))
    await settle()
    expect(sent().at(-1)).toEqual(ADDRESS)
    expect(allow()).toBeUndefined()
  })

  it('asks iOS’s question where it was never asked', async () => {
    push.pushAddress.mockResolvedValue('refused')
    api.getNoticeSettings.mockResolvedValue(settings('sound', true))
    const sheet = await open()
    push.mayAskForPush.mockResolvedValue(true)
    push.pushAddress.mockClear()
    await sheet.get('button').trigger('click')
    await settle()
    expect(push.pushAddress.mock.calls).toEqual([[true]])
    expect(plugin.allowNotifications).not.toHaveBeenCalled()
  })

  it.each<[string, () => void, string]>([
    ['can’t load', () => { api.getNoticeSettings.mockRejectedValue(new Error('offline')) }, 'Couldn’t load your alerts.'],
    ['gets a page instead', () => { api.getNoticeSettings.mockResolvedValue({}) }, 'Couldn’t load your alerts.'],
    ['is no longer offered', () => { api.getNoticeSettings.mockResolvedValue({ offered: false }) }, 'Alerts are off for your family right now.']
  ])('says so when it %s', async (_what, happens, words) => {
    happens()
    const sheet = await open()
    expect(sheet.text()).toContain(words)
    expect(sheet.find('input').exists()).toBe(false)
  })
})

describe('this phone’s address', () => {
  const chosen = async () => { api.getNoticeSettings.mockResolvedValue(settings('sound', true)); (await open()).unmount(); api.saveNoticeSetting.mockClear() }

  it('goes out when it is new or a day old, and not each time the app opens', async () => {
    noteNoticesOffered(true)
    await chosen()
    for (let start = 0; start < 5; start++) await refreshAddress(phone)
    expect(sent()).toEqual([])
    push.pushAddress.mockResolvedValue({ kind: 'apple', address: 'bb' })
    await refreshAddress(phone)
    await refreshAddress(phone)
    expect(sent()).toEqual([{ kind: 'apple', address: 'bb' }])
    await settle(DAY)
    await refreshAddress(phone)
    expect(sent()).toHaveLength(2)
    expect(push.pushAddress.mock.calls.every(([mayAsk]) => mayAsk === false)).toBe(true)
  })

  it('goes out again when our server has none, or it didn’t get there', async () => {
    await chosen()
    api.getNoticeSettings.mockResolvedValue(settings('sound', false))
    api.saveNoticeSetting.mockRejectedValueOnce(new Error('offline'))
    const sheet = await open()
    expect(line(sheet)).toBe('No alerts yet. This phone isn’t set up for them.')
    await sheet.get('button').trigger('click')
    await settle()
    expect(sent()).toEqual([ADDRESS, ADDRESS])
  })

  it('isn’t asked for where no alerts were ever chosen, or for another link', async () => {
    noteNoticesOffered(true)
    await refreshAddress(phone)
    await chosen()
    push.pushAddress.mockClear()
    await refreshAddress({ ...phone, deviceId: 'other' })
    expect(push.pushAddress).not.toHaveBeenCalled()
  })
})

describe('leaving the family', () => {
  it('has our server forget this phone', async () => {
    noteNoticesOffered(true)
    localStorage.setItem(PUSH_ADDRESS_STORAGE_KEY, '{}')
    await leaveNotices(phone)
    expect(api.forgetNoticeSettings).toHaveBeenCalledTimes(1)
    expect(push.stopPush).not.toHaveBeenCalled()
    expect(localStorage.getItem(PUSH_ADDRESS_STORAGE_KEY)).toBeNull()
    expect(useNoticesOffered().value).toBe(false)
  })

  it.each<[string, () => void]>([
    ['has no table for it yet', () => { api.forgetNoticeSettings.mockRejectedValue(new MonitorApiError(503, 'no')) }],
    ['never answers', () => { api.forgetNoticeSettings.mockImplementation(() => new Promise(() => undefined)) }],
    ['never answers, nor does iOS', () => {
      api.forgetNoticeSettings.mockImplementation(() => new Promise(() => undefined))
      push.stopPush.mockImplementation(() => new Promise(() => undefined))
    }]
  ])('goes on when our server %s, and this phone takes no alerts any more', async (_what, happens) => {
    happens()
    const left = vi.fn()
    void leaveNotices(phone).then(left)
    await settle(2 * LEAVE_LIMIT_MS)
    expect(left).toHaveBeenCalled()
    expect(push.stopPush).toHaveBeenCalledTimes(1)
  })

  it('asks nothing in a browser', async () => {
    push.canHavePush.mockReturnValue(false)
    await leaveNotices(phone)
    noteNoticesOffered(true)
    expect(useNoticesOffered().value).toBe(false)
    expect(api.forgetNoticeSettings).not.toHaveBeenCalled()
  })
})
