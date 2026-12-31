// @vitest-environment happy-dom
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { defineComponent, ref } from 'vue'
import type { RoomSourceEvents } from '../utils/roomSource'

// At home the room plays without a new token, so a token is no longer the only
// answer that ends a refusal from before.

const home = vi.hoisted(() => ({ events: null as unknown as RoomSourceEvents, join: vi.fn() }))
vi.mock('livekit-client', () => ({ Room: class {}, RoomEvent: {}, DisconnectReason: {}, Track: { Kind: {} } }))
vi.mock('../composables/useMonitorCredential', () => ({
  useMonitorCredential: () => ({ credential: ref({ deviceId: 'phone', secret: 's', role: 'viewer', monitorId: 'm', householdId: 'h', displayName: 'Phone' }), ready: ref(true), error: ref(null), load: async () => undefined })
}))
const getMediaToken = vi.hoisted(() => vi.fn())
vi.mock('../utils/monitorApi', async original => ({ ...await original<typeof import('../utils/monitorApi')>(), getNurseries: async () => ({}), getMediaToken }))
vi.mock('../utils/direct/homeRoom', () => ({
  directRemembered: () => ({ home: { id: 'm', displayName: 'Maya' }, away: false }),
  rememberDirect: () => undefined,
  openHomeRoom: (_options: unknown, events: RoomSourceEvents) => {
    home.events = events
    return { join: home.join, leave: () => undefined, startAudio: async () => undefined, setPictureWanted: () => undefined, soundBytes: async () => 100, microphoneLevel: () => null }
  }
}))

import { forgetRefusedDevicesForTests, useMonitorViewer } from '../composables/useMonitorViewer'
import { CONFIRM_REFUSAL_MS } from '../composables/useNurseries'
import { MonitorApiError } from '../utils/monitorApi'

enableAutoUnmount(afterEach)
beforeEach(() => { vi.useFakeTimers(); forgetRefusedDevicesForTests() })
afterEach(() => { vi.useRealTimers() })

it.each([
  ['a new connection', () => { home.events.lost() }],
  ['the same one coming back', () => { home.events.reconnecting(); home.events.reconnected(); home.events.lost() }]
])('a refusal hours after one that passed is a first one again, after %s', async (_what, later) => {
  let viewer!: ReturnType<typeof useMonitorViewer>
  mount(defineComponent({ setup() { viewer = useMonitorViewer(); return () => null } }))
  const no = new MonitorApiError(401, 'Device authorization failed')
  home.join.mockReset().mockRejectedValueOnce(no).mockResolvedValueOnce(undefined).mockRejectedValue(no)
  await viewer.connect()
  expect(viewer.state.value).toBe('reconnecting')
  await vi.advanceTimersByTimeAsync(CONFIRM_REFUSAL_MS)
  expect(viewer.state.value).toBe('connected')
  expect(getMediaToken).not.toHaveBeenCalled()

  await vi.advanceTimersByTimeAsync(3 * 60 * 60_000)
  later()
  await vi.advanceTimersByTimeAsync(1_100)
  await flushPromises()
  expect(home.join).toHaveBeenCalledTimes(3)
  expect(viewer.state.value).toBe('reconnecting')
  expect(viewer.error.value).toBeNull()
  // Two in a row still end it.
  await vi.advanceTimersByTimeAsync(CONFIRM_REFUSAL_MS)
  expect(viewer.state.value).toBe('error')
})
