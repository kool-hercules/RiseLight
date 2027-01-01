// @vitest-environment happy-dom
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({ getNoticeSettings: vi.fn(), saveNoticeSetting: vi.fn(), forgetNoticeSettings: vi.fn(), getNurseries: vi.fn(), getNurseryPresence: vi.fn() }))
vi.mock('../utils/monitorApi', async original => ({ ...await original<typeof import('../utils/monitorApi')>(), ...api }))
const push = vi.hoisted(() => ({ canHavePush: vi.fn(() => true), mayAskForPush: vi.fn(), pushAddress: vi.fn(), stopPush: vi.fn(), showsAlerts: vi.fn() }))
vi.mock('../utils/pushAddress', () => push)
const plugin = vi.hoisted(() => ({ allowNotifications: vi.fn(async () => undefined) }))
vi.mock('../utils/nativeMonitorAudio', () => ({ MonitorAudio: plugin }))

import NoticeSettings from '../components/monitor/NoticeSettings.vue'
import { LEAVE_LIMIT_MS, leaveNotices, noteNoticesOffered, PUSH_ADDRESS_STORAGE_KEY, refreshAddress, SAVES_LIMIT_MS, STARTS_WITHIN_MS, stayInNotices, stopLeftoverAlerts, USED_STORAGE_KEY, useNoticesOffered } from '../composables/useNoticeSettings'
import { FRESH_FOR_MS, useNurseries, useNurseriesRefresh } from '../composables/useNurseries'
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
  push.showsAlerts.mockResolvedValue(true)
  stayInNotices(phone)
  push.stopPush.mockReset().mockResolvedValue(undefined)
  api.getNoticeSettings.mockReset().mockResolvedValue(settings())
  api.saveNoticeSetting.mockReset().mockResolvedValue(true)
  api.forgetNoticeSettings.mockReset().mockResolvedValue(undefined)
  api.getNurseries.mockReset().mockResolvedValue(list({ notices: { hears: null, sees: null } }))
})
afterEach(() => {
  // What was just chosen is kept for the whole page.
  vi.advanceTimersByTime(STARTS_WITHIN_MS)
  vi.useRealTimers()
})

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

  it('goes by a short answer about the iPad as by a whole one', async () => {
    const room = { online: true, lastSeenAt: null, capture: 'ready' }
    const short = (notices?: object) => api.getNurseryPresence.mockResolvedValue({ presence: { a: { ...room, ...(notices && { notices }) } }, accessEndsInSeconds: null, pass: 'p' })
    short({ hears: null, sees: null })
    api.getNurseries.mockResolvedValue({ ...list({ notices: { hears: null, sees: null } }), pass: 'p' })
    mount({ setup: () => { useNurseriesRefresh(() => phone); return () => null } })
    const sheet = await open()
    await tap(sheet, 1)
    await settle(120_000)
    const whole = api.getNurseries.mock.calls.length
    short({ hears: true, sees: null })
    await settle(60_000)
    expect(line(sheet)).toBe('Alerts are on for sound. The iPad’s mic is on.')
    // The iPad's page no longer says anything of alerts: they aren't on.
    short()
    await settle(60_000)
    expect(line(sheet)).not.toContain('Alerts are on')
    expect(api.getNurseries).toHaveBeenCalledTimes(whole)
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

describe('the alerts sheet, when things cross', () => {
  const ON = list({ notices: { hears: true, sees: null } })
  const comeBack = async () => { document.dispatchEvent(new Event('visibilitychange')); await settle() }

  it('never says on from before the last choice: Off, and on again at once', async () => {
    api.getNoticeSettings.mockResolvedValue(settings('sound', true))
    api.getNurseries.mockResolvedValue(ON)
    const sheet = await open()
    expect(line(sheet)).toBe('Alerts are on for sound. The iPad’s mic is on.')
    await tap(sheet, 0)
    await tap(sheet, 1)
    expect(line(sheet)).toBe('Alerts are starting up on the iPad…')
    // Nor when the sheet is closed and opened meanwhile.
    sheet.unmount()
    let answer = (_list: object): void => undefined
    api.getNurseries.mockImplementation(() => new Promise(resolve => { answer = resolve }))
    api.getNoticeSettings.mockResolvedValue(settings('sound', true))
    const again = await open()
    await settle(6_000)
    expect(line(again)).toBe('Alerts are starting up on the iPad…')
    answer(ON)
    await settle()
    expect(line(again)).toBe('Alerts are on for sound. The iPad’s mic is on.')
  })

  it('doesn’t take a look that began before the choice for a newer one', async () => {
    api.getNoticeSettings.mockResolvedValue(settings('sound', true))
    api.getNurseries.mockResolvedValue(ON)
    const sheet = await open()
    let answer = (_list: object): void => undefined
    api.getNurseries.mockImplementation(() => new Promise(resolve => { answer = resolve }))
    await settle(6_000)
    await comeBack()
    await tap(sheet, 2)
    answer(ON)
    await settle()
    expect(line(sheet)).toBe('Alerts are starting up on the iPad…')
  })

  it('looks once after Off', async () => {
    api.getNoticeSettings.mockResolvedValue(settings('sound', true))
    const sheet = await open()
    await tap(sheet, 0)
    await settle(3_600_000)
    expect(api.getNurseries).toHaveBeenCalledTimes(2)
  })

  it('goes by the phone’s own permission also when our server doesn’t answer', async () => {
    api.getNoticeSettings.mockResolvedValue(settings('sound', true))
    api.getNurseries.mockResolvedValue(ON)
    const sheet = await open()
    api.getNoticeSettings.mockRejectedValue(new Error('offline'))
    push.showsAlerts.mockResolvedValue(false)
    push.pushAddress.mockResolvedValue('refused')
    await comeBack()
    expect(line(sheet)).toBe('This phone can’t show alerts yet.')
    push.showsAlerts.mockResolvedValue(true)
    push.pushAddress.mockResolvedValue(ADDRESS)
    await comeBack()
    expect(line(sheet)).toBe('Alerts are on for sound. The iPad’s mic is on.')
  })

  it('doesn’t check this phone for good when a choice is tapped meanwhile', async () => {
    api.getNoticeSettings.mockResolvedValue(settings('sound', true))
    let found = (_address: object): void => undefined
    push.pushAddress.mockImplementation(() => new Promise(resolve => { found = resolve }))
    const sheet = await open()
    expect(line(sheet)).toBe('Checking this phone…')
    await tap(sheet, 2)
    found(ADDRESS)
    await settle()
    expect(line(sheet)).toBe('Alerts are starting up on the iPad…')
  })

  it('no longer says that it wasn’t saved once our server has it', async () => {
    const sheet = await open()
    api.saveNoticeSetting.mockRejectedValue(new Error('no answer'))
    await tap(sheet, 1)
    expect(line(sheet)).toBe('That wasn’t saved. Try again.')
    api.saveNoticeSetting.mockResolvedValue(true)
    api.getNoticeSettings.mockResolvedValue(settings('sound', true))
    await comeBack()
    expect(line(sheet)).toBe('Alerts are starting up on the iPad…')
  })
})

describe('"Check again"', () => {
  const silent = { notices: { hears: null, sees: null } }
  const check = async (sheet: Awaited<ReturnType<typeof open>>) => {
    await settle(FRESH_FOR_MS + 1_000)
    await sheet.findAll('button').find(button => button.text() === 'Check again')!.trigger('click')
    await settle(1_000)
  }
  beforeEach(() => api.getNoticeSettings.mockResolvedValue(settings('sound', true)))

  it.each<[string, object, number]>([
    ['doesn’t know of it', silent, 1],
    ['has given up', { notices: 'stopped' }, 1],
    ['says nothing of alerts', {}, 1],
    ['has alerts on', { notices: { hears: true, sees: null } }, 0],
    ['can’t hear the room', { notices: { hears: false, sees: null } }, 0],
    ['had them turned off', { notices: 'off' }, 0],
    ['is off', { ...silent, online: false }, 0]
  ])('sends the choice once more to an iPad that %s: %#', async (_what, room, times) => {
    api.getNurseries.mockResolvedValue(list(room))
    const sheet = await open()
    await settle(1_000)
    api.saveNoticeSetting.mockClear()
    document.dispatchEvent(new Event('visibilitychange'))
    await settle(10_000)
    expect(sent()).toEqual([])
    await check(sheet)
    expect(sent()).toEqual(Array.from({ length: times }, () => ({ nurseryId: 'a', choice: 'sound' })))
    await settle(3_600_000)
    expect(sent()).toHaveLength(times)
  })

  it('sends one each time, in turn, and none that is off', async () => {
    api.getNoticeSettings.mockResolvedValue({ offered: true, reachable: true, rooms: [{ id: 'a', choice: 'sound' }, { id: 'b', choice: 'off' }, { id: 'c', choice: 'sound and movement' }] })
    const one = list(silent).nurseries[0]
    api.getNurseries.mockResolvedValue({ ...list(), nurseries: [one, { ...one, id: 'b' }, { ...one, id: 'c', notices: { hears: true, sees: null } }] })
    const sheet = await open()
    api.saveNoticeSetting.mockClear()
    for (let times = 0; times < 3; times++) await check(sheet)
    expect(sent().map(what => what.nurseryId)).toEqual(['a', 'c', 'a'])
  })

  it('says nothing of one that didn’t get there, as our server has the choice already', async () => {
    api.getNurseries.mockResolvedValue(list(silent))
    const sheet = await open()
    api.saveNoticeSetting.mockRejectedValue(new Error('offline'))
    await check(sheet)
    expect(line(sheet)).toBe('Alerts are starting up on the iPad…')
  })

  const button = (sheet: Awaited<ReturnType<typeof open>>) => sheet.findAll('button').find(one => one.text() === 'Check again')
  const chosenNow = (sheet: Awaited<ReturnType<typeof open>>) => sheet.findAll('input').findIndex(({ element }) => element.checked)

  it.each([['gets there', true], ['doesn’t', false]])('never costs an Off tapped meanwhile, whether the choice sent again %s', async (_what, arrives) => {
    api.getNurseries.mockResolvedValue(list(silent))
    const sheet = await open()
    api.saveNoticeSetting.mockClear()
    let over = (): void => undefined
    api.saveNoticeSetting.mockImplementationOnce(() => new Promise((resolve, reject) => { over = () => arrives ? resolve(true) : reject(new Error('offline')) }))
    await check(sheet)
    await tap(sheet, 2)
    await tap(sheet, 0)
    expect(chosenNow(sheet)).toBe(0)
    expect(sent()).toHaveLength(1)
    over()
    await settle()
    // One after the other, so that Off is what our server hears last.
    expect(sent().map(({ choice }) => choice)).toEqual(['sound', 'off'])
    expect(chosenNow(sheet)).toBe(0)
    expect(sheet.text()).not.toContain('Saving')
  })

  it.each(['coming back to the app', '"Check again"'])('never takes Off back for choices that were read before it was saved: %s', async how => {
    api.getNurseries.mockResolvedValue(list(silent))
    const sheet = await open()
    await settle(FRESH_FOR_MS + 1_000)
    api.saveNoticeSetting.mockClear()
    let saved = (): void => undefined
    let loaded = (): void => undefined
    api.saveNoticeSetting.mockImplementationOnce(() => new Promise(resolve => { saved = () => resolve(true) }))
    api.getNoticeSettings.mockImplementationOnce(() => new Promise(resolve => { loaded = () => resolve(settings('sound', true)) }))
    await tap(sheet, 0)
    if (how === '"Check again"') await button(sheet)!.trigger('click')
    else document.dispatchEvent(new Event('visibilitychange'))
    await settle()
    expect(api.getNoticeSettings).toHaveBeenCalledTimes(2)
    saved()
    await settle()
    loaded()
    await settle(60_000)
    expect(chosenNow(sheet)).toBe(0)
    expect(sent()).toEqual([{ nurseryId: 'a', choice: 'off' }])
  })

  it('goes on saying that a choice wasn’t saved when older choices arrive after that', async () => {
    const sheet = await open()
    let fails = (): void => undefined
    let loaded = (): void => undefined
    api.saveNoticeSetting.mockImplementationOnce(() => new Promise((_resolve, reject) => { fails = () => reject(new Error('offline')) }))
    api.getNoticeSettings.mockImplementationOnce(() => new Promise(resolve => { loaded = () => resolve(settings('sound', true)) }))
    await tap(sheet, 0)
    document.dispatchEvent(new Event('visibilitychange'))
    await settle()
    fails()
    await settle()
    loaded()
    await settle()
    expect(line(sheet)).toBe('That wasn’t saved. Try again.')
  })

  it('says so if the Off tapped meanwhile wasn’t saved', async () => {
    api.getNurseries.mockResolvedValue(list(silent))
    const sheet = await open()
    let over = (): void => undefined
    api.saveNoticeSetting.mockReset().mockRejectedValue(new Error('offline')).mockImplementationOnce(() => new Promise(resolve => { over = () => resolve(true) }))
    await check(sheet)
    await tap(sheet, 0)
    over()
    await settle()
    expect(line(sheet)).toBe('That wasn’t saved. Try again.')
    expect(chosenNow(sheet)).toBe(1)
  })

  it.each([['Alerts stopped. The iPad couldn’t reach RiseLight.', { notices: 'stopped' }], ['No alerts yet. Reload RiseLight on the iPad to update it.', {}]])('looks once more 8 seconds later, and then says what is true: %s', async (text, room) => {
    api.getNurseries.mockResolvedValue(list(room))
    const sheet = await open()
    expect(line(sheet)).toBe(text)
    await button(sheet)!.trigger('click')
    await settle(1_000)
    expect(line(sheet)).toBe('Alerts are starting up on the iPad…')
    const looks = api.getNurseries.mock.calls.length
    await settle(8_000)
    expect(line(sheet)).toBe(text)
    await settle(50_000)
    expect(api.getNurseries).toHaveBeenCalledTimes(looks + 1)
  })

  it('is offered for an iPad that shows no alerts a minute after the choice, also while the list stays new', async () => {
    api.getNoticeSettings.mockResolvedValue(settings())
    api.getNurseries.mockResolvedValue(list(silent))
    mount({ setup: () => { useNurseriesRefresh(() => phone); return () => null } })
    const sheet = await open()
    await settle(STARTS_WITHIN_MS)
    expect(button(sheet)).toBeUndefined()
    await tap(sheet, 1)
    await settle(STARTS_WITHIN_MS - 5_000)
    expect(button(sheet)).toBeUndefined()
    await settle(10_000)
    expect(button(sheet)).toBeDefined()
    api.getNurseries.mockResolvedValue(list({ notices: { hears: true, sees: null } }))
    await settle(61_000)
    expect(button(sheet)).toBeUndefined()
  })

  it('sends nothing without an answer about the iPad', async () => {
    api.getNurseries.mockResolvedValue(list(silent))
    const sheet = await open()
    api.saveNoticeSetting.mockClear()
    api.getNurseries.mockRejectedValue(new Error('offline'))
    await check(sheet)
    expect(sent()).toEqual([])
  })
})

describe('whether alerts are offered', () => {
  it('is remembered for this link, until our server says otherwise', async () => {
    noteNoticesOffered(phone, true)
    vi.resetModules()
    const afresh = await import('../composables/useNoticeSettings')
    expect(afresh.useNoticesOffered(() => phone).value).toBe(true)
    expect(afresh.useNoticesOffered(() => ({ deviceId: 'other' })).value).toBe(false)
    afresh.noteNoticesOffered(phone, false)
    expect(afresh.useNoticesOffered(() => phone).value).toBe(false)
  })
})

describe('this phone’s address', () => {
  const chosen = async () => { api.getNoticeSettings.mockResolvedValue(settings('sound', true)); (await open()).unmount(); api.saveNoticeSetting.mockClear() }

  it('goes out when it is new or a day old, and not each time the app opens', async () => {
    noteNoticesOffered(phone, true)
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
    noteNoticesOffered(phone, true)
    await refreshAddress(phone)
    await chosen()
    push.pushAddress.mockClear()
    await refreshAddress({ ...phone, deviceId: 'other' })
    expect(push.pushAddress).not.toHaveBeenCalled()
  })
})

describe('leaving the family', () => {
  beforeEach(() => localStorage.setItem(USED_STORAGE_KEY, phone.deviceId))

  it('asks nothing where this phone never saved anything', async () => {
    localStorage.removeItem(USED_STORAGE_KEY)
    noteNoticesOffered(phone, false)
    expect(await leaveNotices(phone)).toBe(false)
    expect(api.forgetNoticeSettings).not.toHaveBeenCalled()
    expect(push.stopPush).not.toHaveBeenCalled()
  })

  it('has our server forget this phone also where the page has lost what it stored, if alerts are offered', async () => {
    localStorage.removeItem(USED_STORAGE_KEY)
    noteNoticesOffered(phone, true)
    localStorage.clear()
    expect(await leaveNotices(phone)).toBe(true)
    expect(api.forgetNoticeSettings).toHaveBeenCalledTimes(1)
    // Leaving didn't work after all: the next try does the same.
    stayInNotices(phone)
    expect(await leaveNotices(phone)).toBe(true)
    expect(api.forgetNoticeSettings).toHaveBeenCalledTimes(2)
  })

  it('has our server forget this phone also where only the offer is stored', async () => {
    localStorage.clear()
    noteNoticesOffered(phone, true)
    vi.resetModules()
    const afresh = await import('../composables/useNoticeSettings')
    expect(await afresh.leaveNotices(phone)).toBe(true)
    expect(api.forgetNoticeSettings).toHaveBeenCalledTimes(1)
  })

  it('waits for what is being saved, and then saves nothing more', async () => {
    const sheet = await open()
    let saved = (_value: boolean): void => undefined
    api.saveNoticeSetting.mockImplementation(() => new Promise(resolve => { saved = resolve }))
    await tap(sheet, 1)
    // Its address is on its way; the choice would be next.
    expect(sent()).toEqual([ADDRESS])
    const leaving = leaveNotices(phone)
    await settle()
    expect(api.forgetNoticeSettings).not.toHaveBeenCalled()
    saved(true)
    await leaving
    await settle()
    expect(api.forgetNoticeSettings).toHaveBeenCalledTimes(1)
    expect(sent()).toEqual([ADDRESS])
    expect(localStorage.getItem(PUSH_ADDRESS_STORAGE_KEY)).toBeNull()
    expect(push.stopPush).not.toHaveBeenCalled()
  })

  it('saves no address that iOS gives only now', async () => {
    let found = (_address: object): void => undefined
    push.pushAddress.mockImplementation(() => new Promise(resolve => { found = resolve }))
    const sheet = await open()
    await tap(sheet, 1)
    await leaveNotices(phone)
    found(ADDRESS)
    await settle()
    expect(sent()).toEqual([])
  })

  it('stops a save that hangs, and has iOS take no alerts, as it may still get there', async () => {
    const sheet = await open()
    api.saveNoticeSetting.mockImplementation(() => new Promise(() => undefined))
    await tap(sheet, 1)
    const left = vi.fn()
    void leaveNotices(phone).then(left)
    await settle(SAVES_LIMIT_MS)
    expect(api.saveNoticeSetting.mock.calls[0]![2].aborted).toBe(true)
    expect(api.forgetNoticeSettings).toHaveBeenCalledTimes(1)
    expect(push.stopPush).toHaveBeenCalledTimes(1)
    expect(left).toHaveBeenCalled()
  })

  it('can choose again when leaving didn’t work', async () => {
    await leaveNotices(phone)
    stayInNotices(phone)
    await tap(await open(), 1)
    expect(sent()).toEqual([ADDRESS, { nurseryId: 'a', choice: 'sound' }])
  })

  it('has iOS take no old alerts when it gives no address, as it may have begun to all the same', async () => {
    api.forgetNoticeSettings.mockRejectedValue(new Error('offline'))
    await leaveNotices(phone)
    expect(push.stopPush).toHaveBeenCalledTimes(1)
    push.pushAddress.mockResolvedValue(null)
    const sheet = mount(NoticeSettings, { props: { credential: { ...phone, deviceId: 'next' } } })
    await settle()
    await tap(sheet, 1)
    expect(push.stopPush).toHaveBeenCalledTimes(2)
  })

  it('brings no old alerts back in another family, when neither our server nor iOS answered', async () => {
    api.forgetNoticeSettings.mockRejectedValue(new Error('offline'))
    push.stopPush.mockRejectedValue(new Error('no'))
    await leaveNotices(phone)
    push.stopPush.mockReset().mockResolvedValue(undefined)
    await stopLeftoverAlerts()
    expect(push.stopPush).toHaveBeenCalledTimes(1)
    // Asking for the address has iOS take alerts again. Our server must have it, or that ends again.
    const next = { ...phone, deviceId: 'next' }
    api.saveNoticeSetting.mockRejectedValue(new Error('offline'))
    const sheet = mount(NoticeSettings, { props: { credential: next } })
    await settle()
    await tap(sheet, 1)
    expect(push.stopPush).toHaveBeenCalledTimes(2)
    api.saveNoticeSetting.mockResolvedValue(true)
    await tap(sheet, 1)
    await stopLeftoverAlerts()
    expect(push.stopPush).toHaveBeenCalledTimes(2)
  })

  it('has our server forget this phone', async () => {
    noteNoticesOffered(phone, true)
    localStorage.setItem(PUSH_ADDRESS_STORAGE_KEY, '{}')
    await leaveNotices(phone)
    expect(api.forgetNoticeSettings).toHaveBeenCalledTimes(1)
    expect(push.stopPush).not.toHaveBeenCalled()
    expect(localStorage.getItem(PUSH_ADDRESS_STORAGE_KEY)).toBeNull()
    expect(useNoticesOffered(() => phone).value).toBe(false)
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
    noteNoticesOffered(phone, true)
    expect(useNoticesOffered(() => phone).value).toBe(false)
    expect(api.forgetNoticeSettings).not.toHaveBeenCalled()
  })
})
