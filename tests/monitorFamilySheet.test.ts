// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils'
import { describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'

const family = vi.hoisted(() => ({
  busyFlag: { value: false },
  expired: { value: false },
  makeInvite: vi.fn(async () => undefined),
  forget: vi.fn(),
  leave: vi.fn(async () => undefined)
}))

vi.mock('@zxing/browser', () => ({ BrowserQRCodeReader: class {} }))
vi.mock('../composables/useMonitorFamily', () => ({
  useMonitorFamily: () => ({
    busy: family.busyFlag,
    inviteQr: ref(null),
    inviteExpired: family.expired,
    inviteCountdown: ref('4:55'),
    pending: ref([]),
    devices: ref([]),
    error: ref(null),
    refresh: vi.fn(async () => undefined),
    makeInvite: family.makeInvite,
    decide: vi.fn(),
    isDeciding: vi.fn(() => false),
    revoke: vi.fn(),
    forget: family.forget
  })
}))
vi.mock('../composables/useMonitorViewer', () => ({
  useMonitorViewer: () => ({
    credential: ref({ deviceId: 'o', secret: 's', role: 'owner', monitorId: 'm', householdId: 'h', displayName: 'Parent' }),
    credentialReady: ref(true),
    nurseryId: ref('m'),
    nurseryName: ref('Nursery'),
    severalNurseries: ref(false),
    nurseryUnavailable: ref(false),
    switchNursery: vi.fn(),
    state: ref('connected'),
    error: ref(null),
    muted: ref(false),
    audioBlocked: ref(false),
    videoAvailable: ref(true),
    nativeAudio: false,
    nativeStatus: ref(null),
    nativeError: ref(null),
    nativeAudioStopped: ref(false),
    accessRemovedMessage: 'removed',
    loadCredential: vi.fn(async () => undefined),
    connect: vi.fn(async () => undefined),
    setVideoElement: vi.fn(),
    setAudioElement: vi.fn(),
    setMuted: vi.fn(),
    enableAudio: vi.fn(),
    leave: family.leave,
    listenBoost: ref('louder'),
    setListenBoost: vi.fn()
  })
}))

vi.mock('../utils/monitorApi', async original => ({
  ...await original<typeof import('../utils/monitorApi')>(),
  getNurseries: vi.fn(async () => ({})),
  getUnfinishedNurseryClaim: vi.fn(async () => ({ request: null }))
}))

import Monitor from '../pages/monitor.vue'

const openSheet = async () => {
  const wrapper = mount(Monitor, { global: { stubs: { NuxtLink: { template: '<a><slot /></a>' } } } })
  await wrapper.find('button[aria-label="Family access"]').trigger('click')
  return wrapper
}
const button = (wrapper: Awaited<ReturnType<typeof openSheet>>, label: string) =>
  wrapper.findAll('button').find(candidate => candidate.text() === label)!

describe('a link that adds a nursery', () => {
  it('opens nothing, even for an owner, and leaves the address bar', async () => {
    window.history.replaceState(null, '', `/monitor/?claim=${'c'.repeat(43)}`)
    const wrapper = mount(Monitor, { global: { stubs: { NuxtLink: { template: '<a><slot /></a>' } } } })
    await flushPromises()
    expect(window.location.search).toBe('')
    expect(wrapper.find('.monitor-claim-notice').text()).toContain('If someone sent you the link, ignore it')
    expect(wrapper.find('.family-sheet').exists()).toBe(false)
    expect(wrapper.find('#nursery-name').exists()).toBe(false)
    wrapper.unmount()
  })
})

describe('owner family sheet invite buttons', () => {
  it('disables "Invite another device" while a family action is busy', async () => {
    family.busyFlag.value = false
    family.expired.value = false
    const wrapper = await openSheet()
    expect(button(wrapper, 'Invite another device').attributes('disabled')).toBeUndefined()
    wrapper.unmount()

    family.busyFlag.value = true
    const busy = await openSheet()
    expect(button(busy, 'Invite another device').attributes('disabled')).toBeDefined()
    busy.unmount()
    family.busyFlag.value = false
  })

  it('disables "New code" while busy', async () => {
    family.expired.value = true
    family.busyFlag.value = true
    const wrapper = await openSheet()
    expect(button(wrapper, 'New code').attributes('disabled')).toBeDefined()
    wrapper.unmount()
    family.busyFlag.value = false
    const idle = await openSheet()
    expect(button(idle, 'New code').attributes('disabled')).toBeUndefined()
    idle.unmount()
    family.expired.value = false
  })
})

describe('Leave this family', () => {
  it('forgets the credential (and with it the cached API responses) and the family data in memory', async () => {
    const wrapper = mount(Monitor, { global: { stubs: { NuxtLink: { template: '<a><slot /></a>' } } } })
    await button(wrapper as never, 'Leave this family').trigger('click')
    await button(wrapper as never, 'Leave').trigger('click')
    await vi.waitFor(() => expect(family.forget).toHaveBeenCalledTimes(1))
    expect(family.leave).toHaveBeenCalledTimes(1)
    wrapper.unmount()
  })

  it('says so and keeps the family if the stored secret could not be removed', async () => {
    family.forget.mockClear()
    family.leave.mockRejectedValueOnce(new Error('storage locked'))
    const wrapper = mount(Monitor, { global: { stubs: { NuxtLink: { template: '<a><slot /></a>' } } } })
    await button(wrapper as never, 'Leave this family').trigger('click')
    await button(wrapper as never, 'Leave').trigger('click')
    await vi.waitFor(() => expect(wrapper.text()).toContain('Could not leave this family. Try again.'))
    expect(family.forget).not.toHaveBeenCalled()
    expect(wrapper.find('[aria-label="Leave this family"][role="group"]').exists()).toBe(true)
    wrapper.unmount()
  })
})
