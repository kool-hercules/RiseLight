// @vitest-environment happy-dom
import { mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import MonitorSettings from '../components/MonitorSettings.vue'

const family = {
  credential: { value: {
    deviceId: 'monitor', secret: 'secret', role: 'monitor', monitorId: 'room', householdId: 'home', displayName: 'Nursery'
  } },
  devices: { value: [] },
  pending: { value: [] },
  inviteQr: { value: null },
  busy: { value: false },
  error: { value: null },
  loadCredential: vi.fn(async () => undefined),
  initialize: vi.fn(async () => undefined),
  refresh: vi.fn(async () => undefined),
  makeInvite: vi.fn(async () => undefined),
  decide: vi.fn(async () => undefined),
  revoke: vi.fn(async () => undefined)
}

vi.mock('../composables/useMonitorFamily', () => ({ useMonitorFamily: () => family }))

describe('MonitorSettings', () => {
  beforeEach(() => vi.clearAllMocks())

  it('opens an explicit framing preview before nightly use', async () => {
    const wrapper = mount(MonitorSettings, {
      props: { enabled: true, state: 'connected', viewerCount: 0, cameraFacing: 'user' },
      global: { stubs: { NuxtLink: { template: '<a><slot /></a>' } } }
    })

    const previewButton = wrapper.findAll('button').find(button => button.text().includes('camera and microphone'))!
    await previewButton.trigger('click')
    expect(wrapper.find('video').exists()).toBe(true)
    expect(wrapper.emitted('preview-camera')).toHaveLength(1)

    await previewButton.trigger('click')
    expect(wrapper.emitted('stop-camera-preview')).toHaveLength(1)
    wrapper.unmount()
  })
})
