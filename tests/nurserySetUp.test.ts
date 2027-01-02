// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils'
import { computed, defineComponent, h, ref, watch } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DeviceCredential } from '../types/monitor'
import type { CapturePermission } from '../utils/nurseryStatus'

const api = vi.hoisted(() => ({
  bootstrapMonitor: vi.fn(), createNurseryClaim: vi.fn(), createPairingInvite: vi.fn(), decideNurseryClaim: vi.fn(),
  decidePairing: vi.fn(), getFamilyDevices: vi.fn(), getNurseries: vi.fn(), getNurseryClaimState: vi.fn()
}))
vi.mock('../utils/monitorApi', async original => ({ ...await original<typeof import('../utils/monitorApi')>(), ...api }))
const shown = vi.hoisted(() => ({ codes: [] as string[] }))
vi.mock('qrcode', () => ({ default: { toDataURL: async (code: string) => { shown.codes.push(code); return 'data:image/png;base64,x' } } }))
const credential = ref<DeviceCredential | null>(null)
const save = vi.fn(async (value: DeviceCredential) => { credential.value = value })
const clear = vi.fn(async () => { credential.value = null })
vi.mock('../composables/useMonitorCredential', () => ({ useMonitorCredential: () => ({ credential, save, clear, recheck: async () => credential.value !== null }) }))

import NurserySetUp from '../components/NurserySetUp.vue'
import { SET_UP_IDLE_MS, useNurserySetUp } from '../composables/useNurserySetUp'
import { useMonitorFamily } from '../composables/useMonitorFamily'
import { useNurseryIdentity } from '../composables/useNurseryIdentity'
import { MonitorApiError } from '../utils/monitorApi'
import { readCode } from '../utils/riseLightCode'

const claim = 'c'.repeat(43)
const invite = 'i'.repeat(43)
const nursery: DeviceCredential = { deviceId: 'ipad', secret: 's', role: 'monitor', monitorId: 'temp', householdId: 'own', displayName: 'Nursery device' }
const pending = { id: 'r1', nurseryName: 'Blue room', fingerprint: '482 109', replaces: false, familyName: '', requestedBy: 'Parent iPhone', approvedHere: false }
const before = { householdId: 'own', familyName: '', nursery: { id: 'temp', displayName: 'Fox nursery' }, pending: null }
const after = { householdId: 'theirs', familyName: '', nursery: { id: 'temp', displayName: 'Blue room' }, pending: null }
const online = (value: boolean) => ({ familyName: '', homeNurseryId: 'temp', canManage: false, nurseries: [{ id: 'temp', displayName: 'Blue room', online: value }] })
const ipad = { id: 'ipad', displayName: 'Nursery', role: 'monitor', revokedAt: null }
const phone = { id: 'phone', displayName: 'Parent iPhone', role: 'owner', revokedAt: null }
const wantsFamily = { id: 'p1', displayName: 'Parent iPhone', fingerprint: '730 455', status: 'pending', purpose: 'nursery_pairing', createdAt: '2027-01-11T20:00:00Z' }
const lost = new TypeError('Failed to fetch')

const enabled = ref(false)
/** Every time the monitor's state is saved, as useSettings does. */
const saved: boolean[] = []
const saveMonitor = (value: boolean) => {
  enabled.value = value
  saved.push(value)
  localStorage.setItem('nightlight-settings', JSON.stringify({ version: 3, settings: { monitorEnabled: value } }))
}
const ready = ref(true)
const publisher = { capture: ref<CapturePermission>('ask'), asking: ref(false), failed: ref(false), allowCapture: vi.fn(async () => undefined) }
let wrapper: ReturnType<typeof mount>
let setUp: ReturnType<typeof useNurserySetUp>
const text = () => wrapper.text().replace(/\s+/g, ' ')
const press = async (name: string) => {
  const button = wrapper.findAll('button').find(item => item.text() === name)
  if (!button) throw new Error(`No button "${name}" in: ${text()}`)
  await button.trigger('click')
  await flushPromises()
}
const pass = async (milliseconds: number) => { await vi.advanceTimersByTimeAsync(milliseconds); await flushPromises() }
const open = async () => {
  void setUp.open()
  await pass(10)
}
const asks = (request: object | null) => api.getNurseryClaimState.mockResolvedValue({ ...before, pending: request })

beforeEach(() => {
  vi.useFakeTimers()
  vi.resetAllMocks()
  localStorage.clear()
  sessionStorage.clear()
  saved.length = 0
  shown.codes = []
  credential.value = null
  enabled.value = publisher.asking.value = publisher.failed.value = false
  publisher.capture.value = 'ask'
  publisher.allowCapture.mockImplementation(async () => { publisher.capture.value = 'unsure' })
  save.mockImplementation(async value => { credential.value = value })
  clear.mockImplementation(async () => { credential.value = null })
  api.bootstrapMonitor.mockResolvedValue({ credential: nursery, monitor: { id: 'temp', displayName: 'Fox nursery' } })
  api.getNurseryClaimState.mockResolvedValue(before)
  api.createNurseryClaim.mockResolvedValue({ claim, qrPayload: `https://riselight.test/monitor/?claim=${claim}`, expiresAt: '', expiresInSeconds: 300 })
  api.createPairingInvite.mockResolvedValue({ invite, qrPayload: `https://riselight.test/monitor/?invite=${invite}`, expiresAt: '', expiresInSeconds: 300 })
  api.getFamilyDevices.mockResolvedValue({ devices: [ipad], pending: [] })
  api.getNurseries.mockResolvedValue(online(true))
  useMonitorFamily().forget()
  useNurseryIdentity().setUnfinished(false)
  ready.value = true
  start()
})
const start = () => {
  wrapper = mount(defineComponent({
    setup: () => {
      setUp = useNurserySetUp({ ready, enabled: computed(() => enabled.value), setEnabled: saveMonitor, publisher })
      return () => setUp.isOpen.value ? h(NurserySetUp, { setUp, asking: publisher.asking.value, failed: publisher.failed.value }) : h('p', 'light')
    }
  }))
}
/** The page is loaded again: only what is stored, on the server or here, is still known. */
const reload = async () => {
  wrapper.unmount()
  useMonitorFamily().forget()
  start()
  await pass(10)
}
afterEach(() => {
  wrapper.unmount()
  vi.useRealTimers()
})

describe('the code', () => {
  it('comes after the camera question, and is one for phones with and without a family', async () => {
    let allow!: () => void
    publisher.allowCapture.mockReturnValue(new Promise(resolve => { allow = () => { publisher.capture.value = 'unsure'; resolve(undefined) } }))
    await open()
    expect(text()).toContain('Allow the camera and microphone')
    expect(enabled.value).toBe(true)
    // Nothing is made for somebody who goes no further.
    expect(api.bootstrapMonitor).not.toHaveBeenCalled()
    allow()
    await pass(10)
    expect(text()).toContain('Scan this with the phone you watch on')
    expect(readCode(shown.codes[0])).toEqual({ claim, invite, join: null, name: null })
    // Not a nursery anybody meant to have, until a phone says so.
    expect(useNurseryIdentity().unfinished.value).toBe(true)
  })

  it('renews itself, never while the last one could still be scanned, and goes after 15 minutes', async () => {
    await open()
    await pass(296_000)
    expect(wrapper.find('img').exists()).toBe(false)
    expect(shown.codes).toHaveLength(1)
    await pass(6_000)
    expect(wrapper.find('img').exists()).toBe(true)
    expect(shown.codes).toHaveLength(2)
    await pass(SET_UP_IDLE_MS - 305_000)
    expect(setUp.isOpen.value).toBe(true)
    await pass(5_000)
    expect(text()).toBe('light')
    // Back as it was: the light doesn't warn of a monitor nobody set up.
    expect(enabled.value).toBe(false)
    const asked = api.getNurseryClaimState.mock.calls.length
    await pass(60_000)
    expect(api.getNurseryClaimState.mock.calls).toHaveLength(asked)
  })

  it('stays longer when somebody touches the screen', async () => {
    await open()
    await pass(SET_UP_IDLE_MS - 1_000)
    await wrapper.get('[role="dialog"]').trigger('pointerdown')
    await pass(SET_UP_IDLE_MS - 1_000)
    expect(setUp.isOpen.value).toBe(true)
  })

  it('does not turn down a phone that used the last one in its final seconds', async () => {
    await open()
    await pass(299_000)
    asks(pending)
    await pass(3_000)
    expect(text()).toContain('Use this iPad for Blue room?')
    expect(shown.codes).toHaveLength(1)
  })

  it('shows a request from before instead of a code that would end it', async () => {
    asks(pending)
    await open()
    expect(text()).toContain('Use this iPad for Blue room?')
    expect(api.createNurseryClaim).not.toHaveBeenCalled()
  })

  it.each([
    ['Cancel', () => press('Cancel')],
    ['Close', async () => {
      api.createNurseryClaim.mockRejectedValue(lost)
      await press('Cancel')
      await open()
      await press('Close')
    }],
    ['15 minutes', () => pass(SET_UP_IDLE_MS)],
    ['a reload', () => reload()],
    ['a reload with nobody answering', async () => { api.getNurseryClaimState.mockRejectedValue(lost); await reload() }],
    ['a reload before its identity was made', async () => {
      await press('Cancel')
      credential.value = null
      publisher.capture.value = 'ask'
      publisher.allowCapture.mockReturnValue(new Promise(() => undefined))
      await open()
      await reload()
    }],
    ['two reloads, and Cancel in between', async () => { await reload(); await open(); await press('Cancel'); await reload() }]
  ])('keeps the warning of a nursery that lost its setup, and was on before: %s', async (_what, leave) => {
    enabled.value = true
    await open()
    await leave()
    await pass(10_000)
    expect(enabled.value).toBe(true)
  })

  it('has nothing to switch off once somebody has switched it off, and on again', async () => {
    await open()
    asks({ ...pending, approvedHere: true })
    await reload()
    enabled.value = false
    enabled.value = true
    await reload()
    asks(null)
    await pass(10_000)
    expect(enabled.value).toBe(true)
  })

  it('leaves no identity behind when it arrives after Cancel', async () => {
    let arrive!: () => void
    api.bootstrapMonitor.mockReturnValue(new Promise(resolve => { arrive = () => resolve({ credential: nursery, monitor: { id: 'temp', displayName: 'Fox nursery' } }) }))
    // What anybody sees the moment it is stored (pages/index.vue).
    const seen: boolean[] = []
    save.mockImplementation(async value => { credential.value = value; seen.push(useNurseryIdentity().unfinished.value) })
    await open()
    expect(text()).toContain('Making a new code')
    await press('Cancel')
    expect(enabled.value).toBe(false)
    arrive()
    await pass(10)
    expect(credential.value).toBeNull()
    expect(useNurseryIdentity().unfinished.value).toBe(false)
    // Never seen as a finished nursery on the way either.
    expect(seen).not.toContain(false)
    expect(enabled.value).toBe(false)
  })

  it.each([
    ['the server says why', new MonitorApiError(409, 'Remove them here first'), 'Remove them here first'],
    ['nothing answers', lost, 'Could not make a code. Check the connection and try again.']
  ])('says so when there is none: %s', async (_what, cause, said) => {
    api.createNurseryClaim.mockRejectedValueOnce(cause)
    await open()
    expect(wrapper.get('[role="alert"]').text()).toBe(said)
    await press('Try again')
    expect(wrapper.find('img').exists()).toBe(true)
  })

  it('ends for a device whose access has ended, but not after one refusal', async () => {
    await open()
    api.getNurseryClaimState.mockRejectedValueOnce(new MonitorApiError(401, 'no'))
    await pass(4_500)
    expect(wrapper.find('img').exists()).toBe(true)
    api.getNurseryClaimState.mockRejectedValue(new MonitorApiError(401, 'no'))
    await pass(4_500)
    expect(text()).toContain('This device’s access has ended')
  })
})

describe('a page loaded in the middle of it', () => {
  it.each([
    ['with a code on screen', async () => { await open() }],
    ['before there was an identity', async () => {
      publisher.allowCapture.mockReturnValue(new Promise(() => undefined))
      await open()
    }],
    ['with nobody answering', async () => { await open(); api.getNurseryClaimState.mockRejectedValue(lost) }]
  ])('leaves no warning on the light: %s', async (_what, until) => {
    await until()
    expect(enabled.value).toBe(true)
    await reload()
    expect(enabled.value).toBe(false)
  })

  it('looks only once the settings have been read', async () => {
    await open()
    ready.value = false
    await reload()
    expect(enabled.value).toBe(true)
    ready.value = true
    await pass(10)
    expect(enabled.value).toBe(false)
  })

  it('still moves when the phone confirms an approval that was open', async () => {
    await open()
    asks({ ...pending, approvedHere: true })
    await reload()
    await pass(10_000)
    expect(enabled.value).toBe(true)
    api.getNurseryClaimState.mockResolvedValue(after)
    await pass(2_100)
    expect(credential.value?.householdId).toBe('theirs')
    expect(useNurseryIdentity().unfinished.value).toBe(false)
    expect(enabled.value).toBe(true)
  })

  it.each([
    ['turned down', () => { asks(null) }],
    ['this device refused', () => { api.getNurseryClaimState.mockRejectedValue(new MonitorApiError(401, 'no')) }]
  ])('goes off once that approval is over: %s', async (_what, end) => {
    await open()
    asks({ ...pending, approvedHere: true })
    await reload()
    end()
    await pass(6_100)
    expect(enabled.value).toBe(false)
    const asked = api.getNurseryClaimState.mock.calls.length
    await pass(60_000)
    expect(api.getNurseryClaimState.mock.calls).toHaveLength(asked)
  })

  it('stays on, or goes on again, when a phone turns out to be linked', async () => {
    await open()
    api.getFamilyDevices.mockRejectedValueOnce(lost).mockResolvedValue({ devices: [ipad, phone], pending: [] })
    await reload()
    expect(enabled.value).toBe(false)
    await pass(2_100)
    expect(enabled.value).toBe(true)
    expect(useNurseryIdentity().unfinished.value).toBe(false)
  })

  it('leaves a nursery that works alone', async () => {
    credential.value = nursery
    enabled.value = true
    await reload()
    await pass(10_000)
    expect(enabled.value).toBe(true)
    expect(api.getNurseryClaimState).not.toHaveBeenCalled()
  })
})

describe('another tab that is setting this device up', () => {
  const KEY = 'riselight-set-up-v1'
  const load = async (locks?: { held: { name: string }[] }) => {
    Object.defineProperty(navigator, 'locks', { configurable: true, value: locks && { query: async () => locks, request: async () => undefined } })
    localStorage.setItem(KEY, JSON.stringify({ on: true, tab: 'other', at: Date.now() }))
    saveMonitor(true)
    credential.value = nursery
    useNurseryIdentity().setUnfinished(true)
    saved.length = 0
    await reload()
    await pass(10_000)
  }
  afterEach(() => { Object.defineProperty(navigator, 'locks', { configurable: true, value: undefined }) })

  it('is left to it, and to undo it', async () => {
    await load()
    expect(saved).toEqual([])
    expect(JSON.parse(localStorage.getItem(KEY)!).tab).toBe('other')
    // Through: it is on, and stays on.
    localStorage.removeItem(KEY)
    await pass(10_000)
    expect(enabled.value).toBe(true)
    expect(saved).toEqual([])
  })

  it('takes this page’s monitor off with its own', async () => {
    await load()
    localStorage.setItem('nightlight-settings', JSON.stringify({ version: 3, settings: { monitorEnabled: false } }))
    localStorage.removeItem(KEY)
    await pass(3_000)
    expect(enabled.value).toBe(false)
  })

  it('is cleaned up after once it is closed for good', async () => {
    const locks = { held: [{ name: 'riselight-set-up' }] }
    await load(locks)
    expect(enabled.value).toBe(true)
    locks.held = []
    await pass(5_000)
    expect(enabled.value).toBe(false)
    expect(localStorage.getItem(KEY)).toBeNull()
  })

  it('is cleaned up after in time where a browser can’t say whether it is closed', async () => {
    await load()
    await pass(21 * 60_000)
    expect(enabled.value).toBe(false)
  })

  it('is not undone by a Cancel here', async () => {
    await load()
    await open()
    await press('Cancel')
    expect(enabled.value).toBe(true)
    expect(JSON.parse(localStorage.getItem(KEY)!).tab).toBe('other')
  })

  it('has the last word when it is through before a Cancel here', async () => {
    await open()
    expect(enabled.value).toBe(true)
    localStorage.removeItem(KEY)
    localStorage.removeItem('riselight-set-up-turned-on-v1')
    await press('Cancel')
    await pass(3_000)
    expect(enabled.value).toBe(true)
  })

  it('can’t leave a finished nursery off', async () => {
    await open()
    asks({ ...pending, approvedHere: true })
    await pass(2_100)
    // Whatever that tab saved, this page doesn't hear of it.
    saved.length = 0
    api.getNurseryClaimState.mockResolvedValue(after)
    await pass(2_100)
    expect(text()).toContain('is connected')
    expect(saved).toEqual([true])
    expect(localStorage.getItem(KEY)).toBeNull()
  })
})

describe('a page from before another tab finished setting this device up', () => {
  it.each([['Cancel', () => press('Cancel')], ['15 minutes', () => pass(SET_UP_IDLE_MS)]])('leaves the monitor on: %s', async (_what, leave) => {
    localStorage.setItem('nightlight-settings', JSON.stringify({ version: 3, settings: { monitorEnabled: true } }))
    credential.value = nursery
    expect(enabled.value).toBe(false)
    await open()
    await leave()
    await pass(10_000)
    expect(text()).toBe('light')
    expect(enabled.value).toBe(true)
    expect(saved).not.toContain(false)
    expect(localStorage.getItem('riselight-set-up-v1')).toBeNull()
  })
})

it('needs no crypto.randomUUID, which Safari before 15.4 lacks', async () => {
  vi.stubGlobal('crypto', {})
  vi.resetModules()
  const marker = await import('../utils/setUpMarker')
  expect(marker.markSetUp(true)).toBe(true)
  expect(marker.isOwnSetUp(marker.readSetUp())).toBe(true)
  // Another tab is another one.
  const first = marker.readSetUp()
  sessionStorage.clear()
  vi.resetModules()
  expect((await import('../utils/setUpMarker')).isOwnSetUp(first)).toBe(false)
  vi.unstubAllGlobals()
})

describe('a browser that refuses to note that a set-up is under way', () => {
  beforeEach(() => {
    const real = window.localStorage
    vi.spyOn(window, 'localStorage', 'get').mockReturnValue({
      getItem: (key: string) => real.getItem(key),
      setItem: (key: string, value: string) => {
        if (key.startsWith('riselight-set-up')) throw new Error('full')
        real.setItem(key, value)
      },
      removeItem: (key: string) => real.removeItem(key)
    } as never)
  })
  afterEach(() => { vi.restoreAllMocks() })

  it('leaves no warning after a reload, as the monitor goes on only at the end', async () => {
    await open()
    expect(text()).toContain('Scan this with the phone you watch on')
    expect(enabled.value).toBe(false)
    await reload()
    await pass(10_000)
    expect(enabled.value).toBe(false)
  })

  it('still gets set up, and asks for the camera then', async () => {
    await open()
    expect(publisher.allowCapture).not.toHaveBeenCalled()
    api.getNurseryClaimState.mockResolvedValue(after)
    await pass(2_100)
    expect(text()).toContain('is connected')
    expect(enabled.value).toBe(true)
    expect(publisher.allowCapture).toHaveBeenCalledTimes(1)
  })
})

describe('an iPad whose family has a phone already', () => {
  beforeEach(() => {
    credential.value = nursery
    api.createNurseryClaim.mockRejectedValue(new MonitorApiError(409, 'Remove them here first'))
    api.getFamilyDevices.mockResolvedValue({ devices: [ipad, phone], pending: [wantsFamily] })
  })

  it.each([
    ['Close', false, async () => { await press('Close') }],
    ['Close', true, async () => { await press('Close') }],
    ['a reload', false, reload]
  ])('has its monitor as it was before, after %s (on: %s)', async (_what, was, leave) => {
    enabled.value = was
    await open()
    expect(enabled.value).toBe(true)
    await leave()
    expect(enabled.value).toBe(was)
  })

  it('offers no new family, and doesn’t say it is connected', async () => {
    await open()
    await pass(4_100)
    expect(text()).toContain('Remove them here first')
    expect(text()).not.toContain('Start a new family')
    expect(text()).not.toContain('connected')
  })
})

describe('the question on screen', () => {
  const second = { ...wantsFamily, id: 'p2', displayName: 'Another phone', fingerprint: '111 222' }
  const list = (...requests: object[]) => api.getFamilyDevices.mockResolvedValue({ devices: [ipad], pending: requests })
  it.each([
    ['another phone without a family', () => { list(second, wantsFamily) }],
    ['a phone with a family', () => { asks(pending) }]
  ])('stays until it is answered, when it is asked by %s too', async (_what, also) => {
    await open()
    list(wantsFamily)
    await pass(4_100)
    also()
    await pass(8_100)
    expect(text()).toContain('Start a new family with Parent iPhone?')
    expect(text()).toContain('730 455')
    api.decidePairing.mockResolvedValue({ status: 'approved' })
    await press('Approve')
    expect(api.decidePairing.mock.calls[0].slice(0, 2)).toEqual(['p1', 'approve'])
  })

  it('goes by way of the code when it is over and there is another', async () => {
    await open()
    list(wantsFamily)
    await pass(4_100)
    list(second)
    const steps: string[] = []
    const stop = watch(setUp.step, step => { steps.push(step) }, { flush: 'sync' })
    await pass(4_100)
    stop()
    expect(steps.slice(0, 2)).toEqual(['making', 'first'])
    expect(text()).toContain('Another phone')
  })
})

describe('a single refusal', () => {
  const no = new MonitorApiError(401, 'Device authorization failed')
  it('is looked at again before a code is given up on', async () => {
    api.createNurseryClaim.mockRejectedValueOnce(no)
    await open()
    expect(text()).toContain('Making a new code')
    await pass(5_100)
    expect(wrapper.find('img').exists()).toBe(true)
  })
  it('is final the second time', async () => {
    api.createNurseryClaim.mockRejectedValue(no)
    await open()
    await pass(5_100)
    expect(text()).toContain('This device’s access has ended')
  })
  it.each([[true, 'Now confirm on Parent iPhone'], [false, 'This device’s access has ended']])('of an approval is checked in plain words (let in after all: %s)', async (passing, then) => {
    await open()
    asks(pending)
    await pass(2_100)
    api.decideNurseryClaim.mockRejectedValue(no)
    if (passing) asks({ ...pending, approvedHere: true })
    else api.getNurseryClaimState.mockRejectedValue(no)
    await press('Approve')
    expect(text()).toContain('Checking this device’s access…')
    expect(text()).not.toContain('authorization')
    await pass(5_100)
    expect(text()).toContain(then)
    expect(text()).not.toContain('authorization')
  })
})

describe('the camera', () => {
  it('says that it is blocked, and what that means, before and beside the code', async () => {
    publisher.allowCapture.mockImplementation(async () => { publisher.capture.value = 'blocked' })
    await open()
    expect(text()).toContain('The camera or microphone is blocked')
    expect(text()).toContain('Parents won’t see or hear this room until you allow it.')
    expect(api.bootstrapMonitor).not.toHaveBeenCalled()
    await press('Finish setup without it')
    expect(wrapper.find('img').exists()).toBe(true)
    expect(wrapper.get('[role="alert"]').text()).toContain('The camera or microphone is blocked.')
  })
  it('goes on once it works', async () => {
    publisher.allowCapture.mockImplementationOnce(async () => { publisher.failed.value = true })
    await open()
    expect(text()).toContain('didn’t start')
    publisher.allowCapture.mockImplementationOnce(async () => { publisher.failed.value = false; publisher.capture.value = 'ready' })
    await press('Try again')
    expect(wrapper.find('img').exists()).toBe(true)
  })
  it('waits for somebody slow to tap Allow', async () => {
    publisher.allowCapture.mockImplementation(async () => { publisher.asking.value = true })
    await open()
    expect(text()).toContain('Tap Allow in the question on this screen.')
    publisher.capture.value = 'unsure'
    publisher.asking.value = false
    await pass(10)
    expect(wrapper.find('img').exists()).toBe(true)
  })
})

describe('a phone that has a family', () => {
  const reachRequest = async () => {
    await open()
    asks(pending)
    await pass(2_100)
  }
  const approve = async () => {
    await reachRequest()
    api.decideNurseryClaim.mockResolvedValue({ status: 'confirm' })
    asks({ ...pending, approvedHere: true })
    await press('Approve')
  }

  it('takes the approval here and its own confirmation, and nothing moves before that', async () => {
    await reachRequest()
    expect(text()).toContain('Use this iPad for Blue room?')
    expect(text()).toContain('Asked by Parent iPhone')
    expect(text()).toContain('482 109')
    await approve()
    expect(text()).toContain('Now confirm on Parent iPhone')
    expect(text()).toContain('Nothing has changed yet.')
    await pass(6_000)
    expect(credential.value?.householdId).toBe('own')
    expect(useNurseryIdentity().unfinished.value).toBe(true)
    api.getNurseryClaimState.mockResolvedValue(after)
    await pass(2_100)
    expect(credential.value).toMatchObject({ householdId: 'theirs', monitorId: 'temp', deviceId: 'ipad' })
    expect(useNurseryIdentity().unfinished.value).toBe(false)
    expect(text()).toContain('Blue room is connected')
    expect(enabled.value).toBe(true)
  })

  it('still moves when the screen was left before the phone confirmed', async () => {
    await approve()
    await pass(SET_UP_IDLE_MS)
    expect(text()).toBe('light')
    expect(enabled.value).toBe(true)
    api.getNurseryClaimState.mockResolvedValue(after)
    await pass(2_100)
    expect(credential.value?.householdId).toBe('theirs')
    expect(text()).toBe('light')
  })

  it('shows the next code, and says so, when the phone turned it down', async () => {
    await approve()
    asks(null)
    await pass(2_100)
    expect(text()).toContain('That phone is no longer asking. Nothing has changed.')
    expect(wrapper.find('img').exists()).toBe(true)
    expect(credential.value?.householdId).toBe('own')
  })

  it.each([
    ['is refused', new MonitorApiError(404, 'That request is no longer waiting.')],
    ['gets no answer', lost]
  ])('says it joined after all when cancelling %s because the phone had just confirmed', async (_what, cause) => {
    await approve()
    api.decideNurseryClaim.mockRejectedValue(cause)
    api.getNurseryClaimState.mockResolvedValue(after)
    await press('Cancel')
    expect(credential.value?.householdId).toBe('theirs')
    expect(wrapper.get('[role="alert"]').text()).toContain('The phone confirmed before you cancelled')
  })

  it('keeps the request on screen when cancelling did not get through', async () => {
    await approve()
    api.decideNurseryClaim.mockRejectedValue(lost)
    await press('Cancel')
    expect(text()).toContain('Now confirm on Parent iPhone')
    expect(text()).toContain('Could not turn it down')
    api.getNurseryClaimState.mockResolvedValue(after)
    await pass(2_100)
    expect(text()).toContain('The phone confirmed before you cancelled')
  })

  it('says so when it joined but its camera never connected', async () => {
    await approve()
    api.getNurseries.mockResolvedValue(online(false))
    api.getNurseryClaimState.mockResolvedValue(after)
    await pass(2_100)
    expect(text()).toContain('Connecting Blue room…')
    await pass(33_000)
    expect(wrapper.get('[role="alert"]').text()).toContain('nobody can watch it yet')
    api.getNurseries.mockResolvedValue(online(true))
    await press('Check again')
    expect(text()).toContain('Blue room is connected')
  })

  it('finds out for itself when the answer to an approval is lost', async () => {
    await reachRequest()
    api.decideNurseryClaim.mockRejectedValue(lost)
    api.getNurseryClaimState.mockRejectedValueOnce(lost).mockResolvedValue({ ...before, pending: { ...pending, approvedHere: true } })
    await press('Approve')
    expect(text()).toContain('Checking whether the approval went through')
    await pass(2_100)
    expect(text()).toContain('Now confirm on Parent iPhone')
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
  })

  it('checks where it is before calling a 404 on a second approval a failure', async () => {
    await reachRequest()
    api.decideNurseryClaim.mockRejectedValue(new MonitorApiError(404, 'no longer waiting'))
    api.getNurseryClaimState.mockResolvedValue(after)
    await press('Approve')
    expect(credential.value?.householdId).toBe('theirs')
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
  })

  it('offers the approval again when it really did not go through', async () => {
    await reachRequest()
    api.decideNurseryClaim.mockRejectedValue(new MonitorApiError(503, 'down'))
    await press('Approve')
    expect(text()).toContain('did not go through')
    expect(text()).toContain('Use this iPad for Blue room?')
  })
})

describe('a phone without a family', () => {
  const reachRequest = async () => {
    await open()
    api.getFamilyDevices.mockResolvedValue({ devices: [ipad], pending: [wantsFamily] })
    await pass(4_100)
  }

  it('starts one only with an approval here, by the number', async () => {
    await reachRequest()
    expect(text()).toContain('Start a new family with Parent iPhone?')
    expect(text()).toContain('730 455')
    expect(useNurseryIdentity().unfinished.value).toBe(true)
    api.decidePairing.mockResolvedValue({ status: 'approved' })
    api.getFamilyDevices.mockResolvedValue({ devices: [ipad, phone], pending: [] })
    await press('Approve')
    expect(api.decidePairing.mock.calls[0].slice(0, 2)).toEqual(['p1', 'approve'])
    // The name it gave itself is nobody's choice.
    expect(text()).toContain('This room is connected')
    expect(text()).not.toContain('Fox')
    expect(useNurseryIdentity().unfinished.value).toBe(false)
  })

  it('shows the next code after a Reject', async () => {
    await reachRequest()
    api.decidePairing.mockResolvedValue({ status: 'rejected' })
    api.getFamilyDevices.mockResolvedValue({ devices: [ipad], pending: [] })
    await press('Reject')
    expect(text()).toContain('Turned down. Nothing has changed.')
    expect(wrapper.find('img').exists()).toBe(true)
    expect(useNurseryIdentity().unfinished.value).toBe(true)
  })

  it('never says that nothing changed when an approval went through with its answer lost', async () => {
    await reachRequest()
    api.decidePairing.mockRejectedValue(lost)
    api.getFamilyDevices.mockRejectedValue(lost)
    await press('Approve')
    expect(text()).toContain('Checking whether the approval went through')
    api.getFamilyDevices.mockResolvedValue({ devices: [ipad, phone], pending: [] })
    await pass(4_100)
    expect(text()).toContain('is connected')
    expect(useNurseryIdentity().unfinished.value).toBe(false)
  })

  it('keeps the monitor on when the screen was left before that was known', async () => {
    await reachRequest()
    api.decidePairing.mockRejectedValue(lost)
    api.getFamilyDevices.mockRejectedValue(lost)
    await press('Approve')
    setUp.close()
    await pass(4_100)
    expect(enabled.value).toBe(true)
    api.getFamilyDevices.mockResolvedValue({ devices: [ipad, phone], pending: [] })
    await pass(4_100)
    expect(useNurseryIdentity().unfinished.value).toBe(false)
    expect(enabled.value).toBe(true)
  })
})

it('does nothing on a parent’s phone', async () => {
  credential.value = { ...nursery, role: 'owner' }
  await open()
  expect(text()).toBe('light')
  expect(publisher.allowCapture).not.toHaveBeenCalled()
})

describe('a set-up that is cancelled', () => {
  it.each([['Cancel', () => press('Cancel')], ['15 minutes', () => pass(SET_UP_IDLE_MS)]])('leaves no nursery identity behind: %s', async (_what, leave) => {
    await open()
    expect(credential.value).toEqual(nursery)
    await leave()
    await pass(10)
    expect(credential.value).toBeNull()
    expect(localStorage.getItem('riselight-nursery-unfinished-v1')).toBeNull()
    expect(enabled.value).toBe(false)
    // The next try doesn't cost the server another family.
    const made = api.bootstrapMonitor.mock.calls.length
    await open()
    expect(text()).toContain('Scan this with the phone you watch on')
    expect(api.bootstrapMonitor).toHaveBeenCalledTimes(made)
    expect(useNurseryIdentity().unfinished.value).toBe(true)
  })

  it('clears one left behind by an older version, once the server says that no phone is linked', async () => {
    credential.value = nursery
    useNurseryIdentity().setUnfinished(true)
    api.getNurseryClaimState.mockRejectedValue(lost)
    await reload()
    await pass(5_000)
    expect(credential.value).toEqual(nursery)
    api.getNurseryClaimState.mockResolvedValue(before)
    await pass(5_000)
    expect(credential.value).toBeNull()
  })

  it('keeps one that a phone is linked to, and any nursery that was finished', async () => {
    credential.value = nursery
    useNurseryIdentity().setUnfinished(true)
    api.getFamilyDevices.mockResolvedValue({ devices: [ipad, phone], pending: [] })
    await reload()
    await pass(5_000)
    expect(credential.value).toEqual(nursery)
    await open()
    await press('Cancel')
    await pass(1_000)
    expect(credential.value).toEqual(nursery)
    expect(clear).not.toHaveBeenCalled()
  })
})
