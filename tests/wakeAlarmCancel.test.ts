// @vitest-environment happy-dom
import { mount } from '@vue/test-utils'
import { defineComponent, ref } from 'vue'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { lockStorage } from './helpers/lockStorage'
import { renewWakeAlarms, useWakeAlarm } from '../composables/useWakeAlarm'
import { ALARM_IDS } from '../utils/alarm'
import { createDefaultSettings, SETTINGS_STORAGE_KEY } from '../utils/settings'

const app = vi.hoisted(() => ({
  platform: 'ios',
  cancelScheduled: vi.fn(async () => undefined),
  cancel: vi.fn(async () => undefined),
  schedule: vi.fn(async (_: { notifications: { id: number; schedule: { at: Date } }[] }) => undefined),
  ask: vi.fn(async () => ({ display: 'granted' })),
  permission: 'denied'
}))
vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => true, getPlatform: () => app.platform, isPluginAvailable: () => app.platform === 'ios' },
  registerPlugin: () => ({ cancelScheduled: app.cancelScheduled })
}))
vi.mock('@capacitor/local-notifications', () => ({
  LocalNotifications: { cancel: app.cancel, checkPermissions: async () => ({ display: app.permission }), requestPermissions: app.ask, createChannel: vi.fn(), schedule: app.schedule }
}))

beforeEach(() => {
  vi.clearAllMocks()
  localStorage.clear()
  app.permission = 'denied'
})

const open = async (platform: string) => {
  app.platform = platform
  const page = mount(defineComponent({
    setup() {
      useWakeAlarm({ currentTime: ref(new Date()), override: ref(null) } as never, ref(createDefaultSettings()) as never)
      return () => null
    }
  }))
  await vi.waitFor(() => expect(app.cancel.mock.calls.length + app.cancelScheduled.mock.calls.length).toBe(1))
  page.unmount()
}

// LocalNotifications.cancel waits for iOS's notification service on the queue
// that every plugin call goes through, the monitor's start included.
it('takes old alarms back without holding up other plugin calls on iOS', async () => {
  await open('ios')
  expect(app.cancelScheduled).toHaveBeenCalledWith({ ids: [...ALARM_IDS] })
  expect(app.cancel).not.toHaveBeenCalled()
})

it('uses the plugin on Android', async () => {
  await open('android')
  expect(app.cancel).toHaveBeenCalledOnce()
  expect(app.cancelScheduled).not.toHaveBeenCalled()
})

describe('an app that opens on its rooms, without its light', () => {
  const store = (raw: string) => localStorage.setItem(SETTINGS_STORAGE_KEY, raw)
  const own = () => {
    const settings = createDefaultSettings()
    return { ...settings, autoSchedule: true, schedule: settings.schedule.map(day => ({ ...day, okayTime: '06:15' })) }
  }

  it('plans the next seven again from the schedule somebody set, and changes nothing that is stored', async () => {
    app.platform = 'ios'
    app.permission = 'granted'
    const raw = JSON.stringify({ version: 3, settings: own() })
    store(raw)
    await renewWakeAlarms()
    // Never a moment without any.
    expect(app.cancelScheduled).not.toHaveBeenCalled()
    const planned = app.schedule.mock.calls[0]![0].notifications
    expect(planned.map(({ id }) => id)).toEqual([...ALARM_IDS])
    for (const { schedule: { at } } of planned) {
      expect(at.getTime()).toBeGreaterThan(Date.now())
      expect([at.getHours(), at.getMinutes()]).toEqual([6, 15])
    }
    expect(localStorage.getItem(SETTINGS_STORAGE_KEY)).toBe(raw)
    expect(localStorage.length).toBe(1)
  })

  it('takes back only what the schedule no longer has', async () => {
    app.platform = 'ios'
    app.permission = 'granted'
    store(JSON.stringify({ version: 3, settings: { ...own(), autoSchedule: false } }))
    await renewWakeAlarms()
    expect(app.schedule).not.toHaveBeenCalled()
    expect(app.cancelScheduled).toHaveBeenCalledWith({ ids: [...ALARM_IDS] })
  })

  it('takes nothing back and asks for nothing without settings, an answer or the permission', async () => {
    app.platform = 'ios'
    app.permission = 'granted'
    await renewWakeAlarms()
    store(JSON.stringify({ version: 99, settings: own() }))
    await renewWakeAlarms()
    store(JSON.stringify({ version: 3, settings: own() }))
    const locked = lockStorage()
    await renewWakeAlarms()
    locked.open()
    app.permission = 'prompt'
    await renewWakeAlarms()
    expect(app.cancelScheduled).not.toHaveBeenCalled()
    expect(app.schedule).not.toHaveBeenCalled()
    expect(app.ask).not.toHaveBeenCalled()
  })
})
