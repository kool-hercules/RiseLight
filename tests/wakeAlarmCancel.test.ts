// @vitest-environment happy-dom
import { mount } from '@vue/test-utils'
import { defineComponent, ref } from 'vue'
import { beforeEach, expect, it, vi } from 'vitest'
import { useWakeAlarm } from '../composables/useWakeAlarm'
import { ALARM_IDS } from '../utils/alarm'
import { createDefaultSettings } from '../utils/settings'

const app = vi.hoisted(() => ({
  platform: 'ios',
  cancelScheduled: vi.fn(async () => undefined),
  cancel: vi.fn(async () => undefined)
}))
vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => true, getPlatform: () => app.platform, isPluginAvailable: () => app.platform === 'ios' },
  registerPlugin: () => ({ cancelScheduled: app.cancelScheduled })
}))
vi.mock('@capacitor/local-notifications', () => ({
  LocalNotifications: { cancel: app.cancel, checkPermissions: async () => ({ display: 'denied' }), createChannel: vi.fn(), schedule: vi.fn() }
}))

beforeEach(() => { vi.clearAllMocks() })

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
