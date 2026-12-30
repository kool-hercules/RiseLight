// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'
const api = vi.hoisted(() => ({
  getNurseryClaimState: vi.fn(),
  createNurseryClaim: vi.fn(async (): Promise<unknown> => { throw new Error('offline') }),
  getUnfinishedNurseryClaim: vi.fn(async () => ({ request: null })),
  getNurseries: vi.fn(async () => ({ familyName: '', homeNurseryId: 'room', canManage: true, nurseries: [{ id: 'room', displayName: 'Maya', online: true }] }))
}))
const credentials = { clear: vi.fn(async () => undefined) }
vi.mock('../utils/monitorApi', async original => ({ ...await original<typeof import('../utils/monitorApi')>(), ...api }))
vi.mock('../composables/useMonitorCredential', () => ({
  useMonitorCredential: () => ({ credential: family.credential, clear: credentials.clear, save: vi.fn() })
}))

import NurserySection from '../components/settings/NurserySection.vue'
import PeopleSection from '../components/settings/PeopleSection.vue'
import PairingSlot from '../components/settings/PairingSlot.vue'
import { useNurseryIdentity } from '../composables/useNurseryIdentity'
import { AlreadyInFamilyError } from '../utils/alreadyInFamily'
import { MonitorApiError } from '../utils/monitorApi'
import { DECISION_CONFIRMATION_MS } from '../utils/pairingSlot'

const family = {
  credential: ref<unknown>({
    deviceId: 'monitor', secret: 'secret', role: 'monitor', monitorId: 'room', householdId: 'home', displayName: 'Nursery'
  }),
  devices: ref<unknown[]>([]),
  pending: ref<unknown[]>([]),
  invite: ref<unknown>(null),
  inviteQr: ref<string | null>(null),
  inviteExpired: ref(false),
  inviteCountdown: ref('5:00'),
  busy: ref(false),
  error: ref<string | null>(null),
  loadCredential: vi.fn(async () => undefined),
  initialize: vi.fn(async () => true),
  refresh: vi.fn(async () => undefined),
  makeInvite: vi.fn(async () => undefined),
  decide: vi.fn(async (_id: string, _action: string, _code?: string): Promise<boolean | void> => undefined),
  isDeciding: vi.fn((_id: string) => false),
  revoke: vi.fn(async () => undefined),
  removePerson: vi.fn(async () => undefined),
  forget: vi.fn()
}

vi.mock('../components/family/FamilyInvites.vue', () => ({ default: { template: '<div data-testid="family-invites" />' } }))
vi.mock('../composables/useMonitorFamily', () => ({ useMonitorFamily: () => family }))

const stubs = { NuxtLink: { template: '<a><slot /></a>' } }
const request = { id: 'r1', displayName: 'Parent iPhone', fingerprint: '4821 0937', status: 'pending', createdAt: '2026-12-20T20:01:00Z' }
const buttonNamed = (wrapper: ReturnType<typeof mount>, name: string) =>
  wrapper.findAll('button').find(button => button.text() === name)

beforeEach(() => {
  vi.clearAllMocks()
  api.getNurseryClaimState.mockResolvedValue({ householdId: 'home', familyName: null, nursery: { id: 'room', displayName: 'Nursery' }, pending: null })
  family.devices.value = []
  family.pending.value = []
  family.invite.value = null
  family.inviteQr.value = null
  family.inviteExpired.value = false
  family.error.value = null
})

describe('NurserySection', () => {
  it('opens an explicit framing preview before nightly use', async () => {
    const wrapper = mount(NurserySection, {
      props: { enabled: true, state: 'connected', viewerCount: 0, cameraFacing: 'user' },
      global: { stubs }
    })

    const previewButton = wrapper.findAll('button').find(button => button.text().includes('camera and microphone'))!
    await previewButton.trigger('click')
    expect(wrapper.find('video').exists()).toBe(true)
    expect(wrapper.emitted('preview-camera')).toHaveLength(1)

    await previewButton.trigger('click')
    expect(wrapper.emitted('stop-camera-preview')).toHaveLength(1)
    wrapper.unmount()
  })

  it('shows an error in place of the status line, not as a new line above the controls', async () => {
    const wrapper = mount(NurserySection, {
      props: { enabled: true, state: 'reconnecting', viewerCount: 0, cameraFacing: 'user' },
      global: { stubs }
    })
    expect(wrapper.find('.monitor-status').text()).toBe('reconnecting')
    await wrapper.setProps({ publisherError: 'Camera blocked' })
    expect(wrapper.find('.monitor-status').text()).toBe('Camera blocked')
    expect(wrapper.findAll('[role="alert"]')).toHaveLength(1)
    wrapper.unmount()
  })

  it('says in setup and in Settings that this browser is not for overnight use, and nothing in Safari', async () => {
    const agent = vi.spyOn(navigator, 'userAgent', 'get')
    const open = () => mount(NurserySection, { props: { enabled: true, state: 'connected', viewerCount: 0, cameraFacing: 'user' }, global: { stubs } })
    try {
      agent.mockReturnValue('Mozilla/5.0 (iPad; CPU OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/143.0 Mobile/15E148 Safari/604.1')
      const chrome = open()
      expect(chrome.get('[data-testid="asks-again"]').text()).toContain('Not for overnight use')
      chrome.unmount()
      const nursery = family.credential.value
      family.credential.value = null
      const setup = mount(NurserySection, { props: { enabled: false, state: 'disabled', viewerCount: 0, cameraFacing: 'user' }, global: { stubs } })
      await setup.find('input[aria-label="Baby monitor"]').setValue(true)
      await flushPromises()
      expect(setup.get('[data-testid="set-up-choice"]').text()).toContain('Not for overnight use')
      setup.unmount()
      family.credential.value = nursery
      agent.mockReturnValue('Mozilla/5.0 (iPad; CPU OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1')
      const safari = open()
      expect(safari.find('[data-testid="asks-again"]').exists()).toBe(false)
      safari.unmount()
    } finally {
      agent.mockRestore()
    }
  })

  // The iPad's browser can lose its saved setup. Turning the monitor on used to
  // start a separate nursery at once, which no phone in the family can see.
  describe('with no saved setup', () => {
    const show = () => mount(NurserySection, {
      props: { enabled: false, state: 'disabled', viewerCount: 0, cameraFacing: 'user' }, global: { stubs }
    })
    const setUpNew = async (wrapper: ReturnType<typeof show>) => {
      await buttonNamed(wrapper, 'No, set up a new nursery')!.trigger('click')
      await buttonNamed(wrapper, 'No, this is our first nursery')!.trigger('click')
      await flushPromises()
    }
    const nursery = family.credential.value
    beforeEach(() => { family.credential.value = null })
    afterEach(() => { family.credential.value = nursery })

    it('asks before setting up a new nursery', async () => {
      const wrapper = show()
      await wrapper.find('input[aria-label="Baby monitor"]').setValue(true)
      await flushPromises()
      expect(family.initialize).not.toHaveBeenCalled()
      expect(wrapper.emitted('update-enabled')).toBeUndefined()
      expect(wrapper.find('[data-testid="set-up-choice"]').text()).toContain('Has this nursery been set up before?')

      await buttonNamed(wrapper, 'No, set up a new nursery')!.trigger('click')
      await flushPromises()
      // Once more, saying what a new one means. Nothing is made yet.
      const separate = wrapper.find('[data-testid="separate-family"]')
      expect(separate.text()).toContain('starts a separate family, and phones that watch your other rooms won\'t see it')
      expect(separate.findAll('button').map(button => button.text())).toEqual(['Add to my family', 'No, this is our first nursery', 'Back'])
      expect(wrapper.find('[data-testid="set-up-choice"]').exists()).toBe(false)
      expect(family.initialize).not.toHaveBeenCalled()
      await buttonNamed(wrapper, 'Back')!.trigger('click')
      expect(wrapper.find('[data-testid="set-up-choice"]').exists()).toBe(true)

      await setUpNew(wrapper)
      expect(family.initialize).toHaveBeenCalledTimes(1)
      expect(wrapper.emitted('update-enabled')).toEqual([[true]])
      // While somebody is there to tap Allow.
      expect(wrapper.emitted('allow-capture')).toHaveLength(1)
      wrapper.unmount()
    })

    it('keeps asking when the family code is not used, and leaves no nursery that looks set up', async () => {
      const wrapper = show()
      await wrapper.find('input[aria-label="Baby monitor"]').setValue(true)
      family.initialize.mockImplementationOnce(async () => { family.credential.value = nursery; return true })
      await buttonNamed(wrapper, 'Yes, reconnect it')!.trigger('click')
      await flushPromises()
      expect(api.createNurseryClaim).toHaveBeenCalledTimes(1)
      const askedAgain = () => expect(wrapper.find('[data-testid="set-up-choice"]').exists()).toBe(true)
      askedAgain()
      expect(wrapper.find('[data-testid="nursery-name"]').exists()).toBe(false)
      expect(wrapper.find('input[aria-label="Baby monitor"]').element).toHaveProperty('checked', false)
      expect(useNurseryIdentity().unfinished.value).toBe(true)

      // The same identity shows the next code, and the question steps aside for it.
      api.createNurseryClaim.mockResolvedValueOnce({ qrPayload: 'https://riselight.test/monitor/?claim=x', expiresInSeconds: 300 })
      await buttonNamed(wrapper, 'Yes, reconnect it')!.trigger('click')
      await vi.waitFor(() => expect(wrapper.find('[data-testid="join-family"]').attributes('data-view')).toBe('code'))
      expect(family.initialize).toHaveBeenCalledTimes(1)
      expect(wrapper.find('[data-testid="set-up-choice"]').exists()).toBe(false)
      await buttonNamed(wrapper, 'Cancel')!.trigger('click')
      askedAgain()

      await setUpNew(wrapper)
      expect(useNurseryIdentity().unfinished.value).toBe(false)
      expect(wrapper.find('[data-testid="nursery-name"]').exists()).toBe(true)
      wrapper.unmount()
    })

    it('does not question a setup that another tab has finished', async () => {
      const wrapper = show()
      await wrapper.find('input[aria-label="Baby monitor"]').setValue(true)
      // Found on the way to the code: this tab made nothing.
      family.initialize.mockImplementationOnce(async () => { family.credential.value = nursery; return false })
      api.createNurseryClaim.mockResolvedValueOnce({ qrPayload: 'https://riselight.test/monitor/?claim=x', expiresInSeconds: 300 })
      await buttonNamed(wrapper, 'Yes, reconnect it')!.trigger('click')
      await vi.waitFor(() => expect(wrapper.find('[data-testid="join-family"]').attributes('data-view')).toBe('code'))
      await buttonNamed(wrapper, 'Cancel')!.trigger('click')
      expect(useNurseryIdentity().unfinished.value).toBe(false)
      expect(wrapper.find('[data-testid="set-up-choice"]').exists()).toBe(false)
      expect(wrapper.find('[data-testid="nursery-name"]').exists()).toBe(true)
      wrapper.unmount()
    })

    it('shows the code for the family when that is chosen after all', async () => {
      const wrapper = show()
      await wrapper.find('input[aria-label="Baby monitor"]').setValue(true)
      await buttonNamed(wrapper, 'No, set up a new nursery')!.trigger('click')
      family.initialize.mockImplementationOnce(async () => { family.credential.value = nursery; return true })
      api.createNurseryClaim.mockResolvedValueOnce({ qrPayload: 'https://riselight.test/monitor/?claim=x', expiresInSeconds: 300 })
      await buttonNamed(wrapper, 'Add to my family')!.trigger('click')
      await vi.waitFor(() => expect(wrapper.find('[data-testid="join-family"]').attributes('data-view')).toBe('code'))
      expect(useNurseryIdentity().unfinished.value).toBe(true)
      expect(wrapper.find('[data-testid="separate-family"]').exists()).toBe(false)
      wrapper.unmount()
    })

    it('asks for permission even when Monitor was already on', async () => {
      const wrapper = mount(NurserySection, {
        props: { enabled: true, state: 'disabled', viewerCount: 0, cameraFacing: 'user' }, global: { stubs }
      })
      family.initialize.mockImplementationOnce(async () => { family.credential.value = nursery; return true })
      await setUpNew(wrapper)
      expect(wrapper.emitted('allow-capture')).toHaveLength(1)
      wrapper.unmount()
    })
  })

  it('lets an owner or admin rename and remove nurseries from their phone, and nobody else', async () => {
    const nursery = family.credential.value
    for (const [role, shown] of [['owner', true], ['viewer', false], ['monitor', false]] as const) {
      family.credential.value = { ...nursery as object, role }
      const wrapper = mount(NurserySection, {
        props: { enabled: false, state: 'disabled', viewerCount: 0, cameraFacing: 'user' }, global: { stubs }
      })
      await flushPromises()
      expect(wrapper.find('button[aria-label="Remove Maya"]').exists(), role).toBe(shown)
      wrapper.unmount()
    }
    family.credential.value = nursery
  })

  describe('after this iPad was replaced or its nursery removed', () => {
    const refused = new MonitorApiError(401, 'Device authorization failed')
    const show = async (cause: unknown) => {
      api.getNurseryClaimState.mockRejectedValue(cause)
      const wrapper = mount(NurserySection, {
        props: { enabled: true, state: 'connected', viewerCount: 0, cameraFacing: 'user' }, global: { stubs }
      })
      await flushPromises()
      return wrapper
    }

    it('offers to set it up again, and clears nothing until asked', async () => {
      const wrapper = await show(refused)
      expect(wrapper.text()).toContain('Another browser or device took its place, or it was removed. Nobody can watch through this one.')
      expect(buttonNamed(wrapper, 'Add to an existing family')).toBeUndefined()
      expect(credentials.clear).not.toHaveBeenCalled()
      await buttonNamed(wrapper, 'OK')!.trigger('click')
      await flushPromises()
      expect(credentials.clear).toHaveBeenCalledTimes(1)
      expect(family.forget).toHaveBeenCalledTimes(1)
      expect(wrapper.emitted('update-enabled')).toEqual([[false]])
      expect(buttonNamed(wrapper, 'Add to an existing family')).toBeTruthy()
      wrapper.unmount()
    })

    it('can be used instead of the other one, which only gets it a code to scan', async () => {
      const before = family.credential.value
      const wrapper = await show(refused)
      credentials.clear.mockImplementationOnce(async () => { family.credential.value = null })
      family.initialize.mockImplementationOnce(async () => { family.credential.value = before; return true })
      await buttonNamed(wrapper, 'Use this one instead')!.trigger('click')
      await flushPromises()
      expect(credentials.clear).toHaveBeenCalledTimes(1)
      expect(family.initialize).toHaveBeenCalledTimes(1)
      expect(api.createNurseryClaim).toHaveBeenCalledTimes(1)
      // Not set up until a phone has confirmed.
      expect(useNurseryIdentity().unfinished.value).toBe(true)
      useNurseryIdentity().setUnfinished(false)
      wrapper.unmount()
    })

    it('keeps a newer setup from another tab, and says so', async () => {
      const wrapper = await show(refused)
      credentials.clear.mockRejectedValueOnce(new AlreadyInFamilyError())
      await buttonNamed(wrapper, 'OK')!.trigger('click')
      await flushPromises()
      expect(wrapper.text()).toContain('already set up again in another tab, so nothing was cleared')
      expect(buttonNamed(wrapper, 'OK')).toBeUndefined()
      expect(wrapper.emitted('update-enabled')).toBeUndefined()
      wrapper.unmount()
    })

    it.each([
      ['no connection', new TypeError('Failed to fetch')],
      ['a server error', new MonitorApiError(503, 'Service unavailable')],
      ['a refusal of something else', new MonitorApiError(403, 'No')]
    ])('never offers it for %s', async (_what, cause) => {
      const wrapper = await show(cause)
      expect(buttonNamed(wrapper, 'OK')).toBeUndefined()
      expect(credentials.clear).not.toHaveBeenCalled()
      wrapper.unmount()
    })

    it('notices while settings are open, when the camera loses access', async () => {
      const wrapper = await show(new TypeError('Failed to fetch'))
      api.getNurseryClaimState.mockRejectedValue(refused)
      await wrapper.setProps({ publisherError: 'This device no longer has access to the monitor' })
      await flushPromises()
      expect(buttonNamed(wrapper, 'OK')).toBeTruthy()
      wrapper.unmount()
    })

    it('asks the server again on the tap, and keeps everything without a fresh refusal', async () => {
      const wrapper = await show(refused)
      api.getNurseryClaimState.mockRejectedValue(new TypeError('Failed to fetch'))
      await buttonNamed(wrapper, 'OK')!.trigger('click')
      await flushPromises()
      expect(wrapper.text()).toContain('Could not check with the server')
      expect(credentials.clear).not.toHaveBeenCalled()
      expect(wrapper.emitted('update-enabled')).toBeUndefined()
      wrapper.unmount()
    })
  })
})

describe('PeopleSection', () => {
  it('offers Revoke only for other active devices and revokes the chosen one', async () => {
    const base = { role: 'viewer', lastSeenAt: null, online: false }
    family.devices.value = [
      { ...base, id: 'me', displayName: 'This phone', current: true, revokedAt: null },
      { ...base, id: 'old', displayName: 'Old iPad', current: false, revokedAt: null },
      { ...base, id: 'gone', displayName: 'Gone phone', current: false, revokedAt: '2026-12-01T00:00:00Z' },
      // The server says this device may not revoke it (an admin looking at the owner).
      { ...base, role: 'owner', id: 'boss', displayName: 'Owner phone', current: false, revokedAt: null, canRevoke: false }
    ]
    const wrapper = mount(PeopleSection, { props: { enabled: true }, global: { stubs } })
    const revokeButtons = wrapper.findAll('button').filter(button => button.text() === 'Revoke')
    expect(revokeButtons).toHaveLength(1)
    expect(wrapper.text()).not.toContain('Gone phone')
    await revokeButtons[0].trigger('click')
    expect(family.revoke).toHaveBeenCalledWith('old')
    wrapper.unmount()
  })

  describe('someone with several phones', () => {
    const base = { role: 'viewer', accessRole: 'caregiver', lastSeenAt: null, online: false, current: false, revokedAt: null, canRevoke: true }
    const nana = [
      { ...base, id: 'phone', displayName: 'Nana iPhone', memberId: 'nana', memberName: 'Nana', canRemoveMember: true },
      { ...base, id: 'joe', displayName: 'Joe', memberId: 'joe', memberName: 'Joe', canRemoveMember: true },
      { ...base, id: 'tablet', displayName: 'Nana iPad', memberId: 'nana', memberName: 'Nana', canRemoveMember: true, online: true }
    ]
    const open = (devices: unknown[]) => {
      family.devices.value = devices
      return mount(PeopleSection, { props: { enabled: true }, global: { stubs } })
    }

    it('is listed once, with their phones', () => {
      const wrapper = open(nana)
      expect(wrapper.findAll('ul[aria-label="Who has access"] > li')).toHaveLength(2)
      expect(wrapper.find('ul[aria-label="Nana’s phones"]').text()).toMatch(/Nana iPhone.*Nana iPad/s)
      expect(wrapper.text()).toContain('Caregiver, 2 phones')
      wrapper.unmount()
    })

    it('warns that the other phones keep watching before revoking one', async () => {
      const wrapper = open(nana)
      await wrapper.find('[aria-label="Revoke Nana iPhone"]').trigger('click')
      expect(family.revoke).not.toHaveBeenCalled()
      expect(wrapper.find('[aria-label="Revoke Nana iPhone?"]').text()).toContain('Nana iPad keeps access')
      await buttonNamed(wrapper, 'Revoke this phone')!.trigger('click')
      expect(family.revoke).toHaveBeenCalledWith('phone')
      wrapper.unmount()
    })

    it('can be removed as a person, after a second tap', async () => {
      const wrapper = open(nana)
      await wrapper.find('[aria-label="Remove person: Nana"]').trigger('click')
      expect(wrapper.find('[aria-label="Remove Nana?"]').text()).toContain('All 2 of their phones stop')
      expect(family.removePerson).not.toHaveBeenCalled()
      await buttonNamed(wrapper, 'Yes, remove')!.trigger('click')
      expect(family.removePerson).toHaveBeenCalledWith('nana')
      wrapper.unmount()
    })

    it('on the nursery, which cannot remove people, says to revoke each phone', async () => {
      const wrapper = open(nana.map(device => ({ ...device, canRemoveMember: false })))
      expect(wrapper.text()).not.toContain('Remove person')
      await wrapper.find('[aria-label="Revoke Nana iPad"]').trigger('click')
      expect(wrapper.text()).toContain('revoke each phone')
      wrapper.unmount()
    })
  })

  it('keeps people invited from a phone out of the pairing slot, in cards under the list', async () => {
    family.pending.value = [{ ...request, id: 'remote', displayName: 'Grandma', purpose: 'member', role: 'caregiver', canDecide: true }]
    const wrapper = mount(PeopleSection, { props: { enabled: true }, global: { stubs } })
    expect(wrapper.findComponent(PairingSlot).text()).not.toContain('Grandma')
    const card = wrapper.find('[data-testid="join-request"]')
    expect(card.text()).toContain('Grandma wants to join')
    // Nothing above the card may move while its code is typed.
    const phone = (id: string) => ({ id, displayName: `Phone ${id}`, role: 'viewer', memberId: id, memberName: `Phone ${id}`, online: false, current: false, revokedAt: null })
    family.devices.value = [phone('a')]
    await flushPromises()
    const people = () => wrapper.findAll('ul[aria-label="Who has access"] > li').length
    expect(people()).toBe(1)
    await card.find('input').trigger('focus')
    await card.find('input').setValue('482109')
    family.devices.value = [phone('a'), phone('b')]
    await flushPromises()
    expect(people()).toBe(1)

    family.decide.mockResolvedValueOnce(true)
    await card.find('form').trigger('submit')
    await flushPromises()
    expect(family.decide).toHaveBeenCalledWith('remote', 'approve', '482109')
    expect(people()).toBe(2)
    wrapper.unmount()
  })

  it('invites remotely on a parent’s phone, monitor on or off', async () => {
    const nursery = family.credential.value
    family.credential.value = { ...nursery as object, role: 'owner' }
    const wrapper = mount(PeopleSection, { props: { enabled: false }, global: { stubs } })
    expect(wrapper.find('[data-testid="family-invites"]').exists()).toBe(true)
    expect(wrapper.findComponent(PairingSlot).exists()).toBe(false)
    expect(buttonNamed(wrapper, 'Go to Nurseries')).toBeUndefined()
    wrapper.unmount()
    family.credential.value = nursery
  })

  it('points to Nurseries while the monitor is off', async () => {
    const wrapper = mount(PeopleSection, { props: { enabled: false }, global: { stubs } })
    expect(wrapper.findComponent(PairingSlot).exists()).toBe(false)
    await buttonNamed(wrapper, 'Go to Nurseries')!.trigger('click')
    expect(wrapper.emitted('open-section')).toEqual([['nurseries']])
    wrapper.unmount()
  })
})

describe('PairingSlot', () => {
  it('shows the countdown while the QR is live, then Code expired with a New code button', async () => {
    const wrapper = mount(PairingSlot)
    expect(buttonNamed(wrapper, 'Invite family')).toBeTruthy()

    family.inviteQr.value = 'data:image/png;qr'
    family.invite.value = { invite: 'x', qrPayload: 'https://riselight.test/?invite=x', expiresAt: '2026-12-20T20:05:00Z' }
    family.inviteCountdown.value = '4:07'
    await flushPromises()
    expect(wrapper.find('img[alt="One-time family pairing QR code"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('Expires in 4:07')

    family.inviteExpired.value = true
    await flushPromises()
    expect(wrapper.find('img[alt="One-time family pairing QR code"]').exists()).toBe(false)
    expect(wrapper.text()).toContain('Code expired')
    await buttonNamed(wrapper, 'New code')!.trigger('click')
    expect(family.makeInvite).toHaveBeenCalledTimes(1)
    wrapper.unmount()
  })

  it('swaps the code for the approval card, confirms the approval in place, then resets', async () => {
    vi.useFakeTimers()
    family.inviteQr.value = 'data:image/png;qr'
    family.invite.value = { invite: 'x', qrPayload: 'q', expiresAt: '2026-12-20T20:05:00Z' }
    const wrapper = mount(PairingSlot)
    expect(wrapper.attributes('data-view')).toBe('qr')

    family.pending.value = [request]
    await flushPromises()
    expect(wrapper.attributes('data-view')).toBe('request')
    expect(wrapper.text()).toContain('4821 0937')

    family.decide.mockImplementationOnce(async () => { family.pending.value = [] })
    family.inviteQr.value = null
    family.invite.value = null
    await buttonNamed(wrapper, 'Approve')!.trigger('click')
    await flushPromises()
    expect(family.decide).toHaveBeenCalledWith('r1', 'approve')
    expect(wrapper.attributes('data-view')).toBe('done')
    expect(wrapper.text()).toContain('Parent iPhone can now watch Maya')

    vi.advanceTimersByTime(DECISION_CONFIRMATION_MS)
    await flushPromises()
    expect(wrapper.attributes('data-view')).toBe('idle')
    wrapper.unmount()
    vi.useRealTimers()
  })

  it('keeps the card and shows the error in its reserved line when a decision fails', async () => {
    family.pending.value = [request]
    family.decide.mockRejectedValueOnce(new Error('Network down'))
    const wrapper = mount(PairingSlot)
    const errorLine = wrapper.find('.pairing-slot__error')
    expect(errorLine.exists()).toBe(true)
    expect(errorLine.text()).toBe('')

    await buttonNamed(wrapper, 'Approve')!.trigger('click')
    await flushPromises()
    expect(wrapper.attributes('data-view')).toBe('request')
    expect(wrapper.find('.pairing-slot__error').text()).toBe('Network down')
    expect(wrapper.find('.pairing-slot__error').attributes('role')).toBe('alert')
    wrapper.unmount()
  })

  it('treats a request still waiting after decide as not done (the family error explains)', async () => {
    family.pending.value = [request]
    family.decide.mockImplementationOnce(async () => { family.error.value = 'Could not approve this device' })
    const wrapper = mount(PairingSlot)
    await buttonNamed(wrapper, 'Approve')!.trigger('click')
    await flushPromises()
    expect(wrapper.attributes('data-view')).toBe('request')
    expect(wrapper.find('.pairing-slot__error').text()).toBe('Could not approve this device')
    wrapper.unmount()
  })

  it('ignores a second tap while a decision is in flight', async () => {
    family.pending.value = [request]
    let finish: () => void = () => undefined
    family.decide.mockImplementationOnce(() => new Promise<undefined>(resolve => { finish = () => resolve(undefined) }))
    const wrapper = mount(PairingSlot)
    await buttonNamed(wrapper, 'Approve')!.trigger('click')
    await buttonNamed(wrapper, 'Reject')!.trigger('click')
    expect(family.decide).toHaveBeenCalledTimes(1)
    finish()
    await flushPromises()
    wrapper.unmount()
  })

  it('disables Approve and Reject while the family store is already deciding that request', async () => {
    family.pending.value = [request]
    family.isDeciding.mockImplementation((id: string) => id === 'r1')
    const wrapper = mount(PairingSlot)
    expect(buttonNamed(wrapper, 'Approve')!.attributes('disabled')).toBeDefined()
    expect(buttonNamed(wrapper, 'Reject')!.attributes('disabled')).toBeDefined()
    family.isDeciding.mockImplementation(() => false)
    wrapper.unmount()
  })
})
