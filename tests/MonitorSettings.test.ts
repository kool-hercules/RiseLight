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
  invite: { value: null },
  inviteQr: { value: null },
  inviteExpired: { value: false },
  inviteCountdown: { value: '5:00' },
  busy: { value: false },
  error: { value: null },
  loadCredential: vi.fn(async () => undefined),
  initialize: vi.fn(async () => undefined),
  refresh: vi.fn(async () => undefined),
  makeInvite: vi.fn(async () => undefined),
  decide: vi.fn(async () => undefined),
  isDeciding: vi.fn(() => false),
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
  it('offers Revoke only for other active devices and revokes the chosen one', async () => {
    const base = { role: 'viewer', lastSeenAt: null, online: false }
    family.devices.value = [
      { ...base, id: 'me', displayName: 'This phone', current: true, revokedAt: null },
      { ...base, id: 'old', displayName: 'Old iPad', current: false, revokedAt: null },
      { ...base, id: 'gone', displayName: 'Gone phone', current: false, revokedAt: '2026-12-01T00:00:00Z' },
      // The server says this device may not revoke it (an admin looking at the owner).
      { ...base, role: 'owner', id: 'boss', displayName: 'Owner phone', current: false, revokedAt: null, canRevoke: false }
    ] as never
    const wrapper = mount(MonitorSettings, {
      props: { enabled: true, state: 'connected', viewerCount: 0, cameraFacing: 'user' },
      global: { stubs: { NuxtLink: { template: '<a><slot /></a>' } } }
    })
    const revokeButtons = wrapper.findAll('button').filter(button => button.text() === 'Revoke')
    expect(revokeButtons).toHaveLength(1)
    await revokeButtons[0].trigger('click')
    expect(family.revoke).toHaveBeenCalledWith('old')
    family.devices.value = []
    wrapper.unmount()
  })
  it('shows the countdown while the QR is live, then Code expired with a New code button', async () => {
    const wrapper = mount(MonitorSettings, {
      props: { enabled: true, state: 'connected', viewerCount: 0, cameraFacing: 'user' },
      global: { stubs: { NuxtLink: { template: '<a><slot /></a>' } } }
    })
    family.inviteQr.value = 'data:image/png;qr' as never
    family.invite.value = { invite: 'x', qrPayload: 'https://riselight.test/?invite=x', expiresAt: '2026-12-20T20:05:00Z' } as never
    family.inviteCountdown.value = '4:07'
    await wrapper.vm.$forceUpdate()
    expect(wrapper.find('img[alt="One-time family pairing QR code"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('Expires in 4:07')

    family.inviteExpired.value = true as never
    await wrapper.vm.$forceUpdate()
    expect(wrapper.find('img[alt="One-time family pairing QR code"]').exists()).toBe(false)
    expect(wrapper.text()).toContain('Code expired')
    await wrapper.findAll('button').find(button => button.text() === 'New code')!.trigger('click')
    expect(family.makeInvite).toHaveBeenCalledTimes(1)

    family.inviteQr.value = null as never
    family.invite.value = null as never
    family.inviteExpired.value = false as never
    wrapper.unmount()
  })
})
