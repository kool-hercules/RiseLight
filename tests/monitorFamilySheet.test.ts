// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils'
import { describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'

const family = vi.hoisted(() => ({
  role: 'owner',
  forget: vi.fn(),
  leave: vi.fn(async () => undefined)
}))

vi.mock('@zxing/browser', () => ({ BrowserQRCodeReader: class {} }))
vi.mock('../composables/useMonitorFamily', () => ({
  useMonitorFamily: () => ({
    busy: ref(false),
    pending: ref([]),
    devices: ref([]),
    error: ref(null),
    refresh: vi.fn(async () => undefined),
    decide: vi.fn(),
    isDeciding: vi.fn(() => false),
    revoke: vi.fn(),
    forget: family.forget
  })
}))
const invites = vi.hoisted(() => ({ forget: vi.fn(), waiting: { value: 0 } }))
vi.mock('../composables/useFamilyInvites', () => ({
  useFamilyInvites: () => ({ waitingCount: invites.waiting, forget: invites.forget }),
  useFamilyInvitesPolling: vi.fn()
}))
vi.mock('../components/family/FamilyInvites.vue', () => ({ default: { template: '<div data-testid="family-invites" />' } }))
vi.mock('../composables/useMonitorViewer', () => ({
  useMonitorViewer: () => ({
    credential: ref({ deviceId: 'o', secret: 's', role: family.role, monitorId: 'm', householdId: 'h', displayName: 'Parent' }),
    credentialReady: ref(true),
    nurseryId: ref('m'),
    nurseryName: ref('Nursery'),
    severalNurseries: ref(false),
    nurseryUnavailable: ref(false),
    nurseryRemoved: ref(false),
    switchNursery: vi.fn(),
    state: ref('connected'),
    error: ref(null),
    muted: ref(false),
    audioBlocked: ref(false), talkLine: () => null, hush: () => undefined, talks: ref(null), soundHold: ref(null), soundLevel: async () => .01,
    videoAvailable: ref(true), homeStreaming: ref(false), homeOnly: ref(false), picture: ref('moving'), resumePicture: vi.fn(),
    soundAvailable: viewing.audio,
    nurseryCapture: viewing.capture,
    nativeAudio: false,
    nativeStatus: ref(null),
    nativeError: ref(null),
    nativeAudioStopped: ref(false), nativeCantStart: ref(false),
    backgroundSound: ref(true), accessRemovedMessage: 'removed',
    loadCredential: vi.fn(async () => undefined),
    connect: vi.fn(async () => undefined),
    tellRoom: vi.fn(() => false), listenToRoom: vi.fn(), setVideoElement: vi.fn(),
    setAudioElement: vi.fn(),
    setMuted: vi.fn(),
    soundReceived: async () => ({ bytes: performance.now(), peak: 0.1 }),
    enableAudio: vi.fn(),
    leave: family.leave
  })
}))

vi.mock('../utils/monitorApi', async original => ({
  ...await original<typeof import('../utils/monitorApi')>(),
  getNurseries: vi.fn(async () => ({})),
  getUnfinishedNurseryClaim: vi.fn(async () => ({ request: null }))
}))

const viewing = { audio: ref(true), capture: ref<string | null>(null) }

import Monitor from '../pages/monitor.vue'

vi.stubGlobal('navigateTo', vi.fn(async () => undefined))

const pressIn = (wrapper: { findAll: ReturnType<typeof mount>['findAll'] }, label: string) =>
  wrapper.findAll('button').find(candidate => candidate.text().startsWith(label))!.trigger('click')
const openMore = async () => {
  const wrapper = mount(Monitor, { global: { stubs: { NuxtLink: { template: '<a><slot /></a>' } } } })
  await wrapper.get('button[aria-label="More"]').trigger('click')
  return wrapper
}
const openSheet = async (part = 'People') => {
  const wrapper = await openMore()
  await pressIn(wrapper, part)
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
    expect(wrapper.find('[data-testid="claim-opened"]').text()).toContain('Did someone send you this link? Ignore it.')
    expect(wrapper.find('.family-sheet').exists()).toBe(false)
    expect(wrapper.find('#nursery-name').exists()).toBe(false)
    wrapper.unmount()
  })
})

describe('a picture without sound', () => {
  it('names the nursery and says there is no sound', async () => {
    vi.useFakeTimers()
    const wrapper = mount(Monitor, { global: { stubs: { NuxtLink: { template: '<a><slot /></a>' } } } })
    await vi.advanceTimersByTimeAsync(20_000)
    expect(wrapper.text()).not.toContain('No sound')
    for (const [silent, restored, text] of [
      [() => { viewing.audio.value = false }, () => { viewing.audio.value = true }, 'No sound from Nursery'],
      [() => { viewing.capture.value = 'failed' }, () => { viewing.capture.value = null }, 'Nursery: camera or microphone stopped. You may hear nothing.'],
      [() => { viewing.capture.value = 'camera' }, () => { viewing.capture.value = null }, 'Nursery: the camera stopped.'],
      [() => { viewing.capture.value = 'camera-blocked' }, () => { viewing.capture.value = null }, 'Nursery: the camera is blocked.'],
      // What the nursery sends is no proof that it arrives here.
      [() => { viewing.capture.value = 'camera'; viewing.audio.value = false }, () => { viewing.capture.value = null; viewing.audio.value = true }, 'No sound from Nursery']
    ] as const) {
      silent()
      await vi.advanceTimersByTimeAsync(5_100)
      expect(wrapper.find('.monitor-audio-notice').text()).toBe(text)
      restored()
      await vi.advanceTimersByTimeAsync(100)
      expect(wrapper.find('.monitor-audio-notice').exists()).toBe(false)
    }
    wrapper.unmount()
    vi.useRealTimers()
  })
})

describe('family sheet', () => {
  it('shows the list of nurseries to owners and admins only', async () => {
    for (const [role, shown] of [['owner', true], ['viewer', false]] as const) {
      family.role = role
      const wrapper = await openMore()
      expect(wrapper.findAll('button').some(row => /^(Rooms|Scan an iPad’s code)/.test(row.text()))).toBe(shown)
      if (shown) {
        await pressIn(wrapper, 'Rooms')
        expect(wrapper.find('.family-sheet #nurseries-heading').exists()).toBe(true)
        expect(wrapper.find('[data-testid="nursery-add"]').exists()).toBe(true)
      }
      wrapper.unmount()
    }
    family.role = 'owner'
  })

  it.each(['owner', 'viewer'])('opens invitations for a %s phone', async role => {
    family.role = role
    const wrapper = await openSheet()
    expect(wrapper.find('.family-sheet [data-testid="family-invites"]').exists()).toBe(true)
    wrapper.unmount()
    family.role = 'owner'
  })

  it('badges the family button while someone waits for approval', async () => {
    invites.waiting.value = 2
    const wrapper = await openSheet()
    expect(wrapper.find('.monitor-badge').text()).toBe('2')
    wrapper.unmount()
    invites.waiting.value = 0
    const quiet = await openSheet()
    expect(quiet.find('.monitor-badge').exists()).toBe(false)
    quiet.unmount()
  })
})

describe('Leave this family', () => {
  it('forgets the credential (and with it the cached API responses) and the family data in memory', async () => {
    const wrapper = await openMore()
    await button(wrapper as never, 'Leave this family').trigger('click')
    await button(wrapper as never, 'Leave').trigger('click')
    await vi.waitFor(() => expect(family.forget).toHaveBeenCalledTimes(1))
    expect(family.leave).toHaveBeenCalledTimes(1)
    expect(invites.forget).toHaveBeenCalledTimes(1)
    wrapper.unmount()
  })

  it('says so and keeps the family if the stored secret could not be removed', async () => {
    family.forget.mockClear()
    family.leave.mockRejectedValueOnce(new Error('storage locked'))
    const wrapper = await openMore()
    await button(wrapper as never, 'Leave this family').trigger('click')
    await button(wrapper as never, 'Leave').trigger('click')
    await vi.waitFor(() => expect(wrapper.text()).toContain('Could not leave this family. Try again.'))
    expect(family.forget).not.toHaveBeenCalled()
    expect(wrapper.find('[aria-label="Leave this family"][role="group"]').exists()).toBe(true)
    wrapper.unmount()
  })
})
