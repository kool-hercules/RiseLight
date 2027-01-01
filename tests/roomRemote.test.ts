// @vitest-environment happy-dom
import { mount } from '@vue/test-utils'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { defineComponent, ref } from 'vue'
import type { RoomSourceEvents } from '../utils/roomSource'

// When a watching phone asks the iPad how the room is.

const home = vi.hoisted(() => ({ events: null as unknown as RoomSourceEvents, asked: 0 }))
const offered = vi.hoisted(() => ({ canControl: true }))
vi.mock('livekit-client', () => ({ Room: class {}, RoomEvent: {}, DisconnectReason: {}, Track: { Kind: {} } }))
vi.mock('../composables/useMonitorCredential', () => ({
  useMonitorCredential: () => ({ credential: ref({ deviceId: 'phone', secret: 's', role: 'member', monitorId: 'm', householdId: 'h', displayName: 'Phone' }), ready: ref(true), error: ref(null), load: async () => undefined })
}))
vi.mock('../composables/useNurseries', async original => ({
  ...await original<typeof import('../composables/useNurseries')>(),
  useNurseries: () => ({ list: ref({ nurseries: [], ...offered }), refusal: ref(null), refresh: async () => undefined, forget: () => undefined })
}))
vi.mock('../utils/direct/homeRoom', () => ({
  directRemembered: () => ({ home: { id: 'm', displayName: 'Maya' }, away: false }),
  rememberDirect: () => undefined,
  openHomeRoom: (_options: unknown, events: RoomSourceEvents) => {
    home.events = events
    return { join: async () => undefined, leave: () => undefined, setPictureWanted: () => undefined, soundBytes: async () => 0, tell: () => { home.asked++; return true } }
  }
}))
import { useMonitorViewer } from '../composables/useMonitorViewer'
import { useRoomRemote } from '../composables/useRoomRemote'

beforeEach(() => { vi.useFakeTimers(); home.asked = 0 })
afterEach(() => { vi.useRealTimers() })

it.each([['asks again at once when it goes another way', true, 2], ['asks nothing where our server doesn’t offer it', false, 0]])('%s', async (_, canControl, times) => {
  offered.canControl = canControl
  let viewer!: ReturnType<typeof useMonitorViewer>
  const page = mount(defineComponent({ setup() { viewer = useMonitorViewer(); useRoomRemote(viewer); return () => null } }))
  await viewer.connect()
  home.events.moved!()
  expect(home.asked).toBe(times)
  page.unmount()
  home.events.moved!()
  expect(home.asked).toBe(times)
})
