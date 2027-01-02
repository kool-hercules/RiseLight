// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { MemoryStorage } from './helpers/memoryStorage'
import { lockStorage } from './helpers/lockStorage'
import { isPhoneDevice, readLightUsed, readMonitorOn, readOpensOn, startPage, writeOpensOn, type StartFacts } from '../utils/startPage'
import { readStoredSettings } from '../utils/settings'

const nothing: StartFacts = { linkedAs: null, monitorOn: false, monitorOff: true, opensOn: null, joining: false, lightUsed: false, phone: true, browser: false }
const every = <K extends keyof StartFacts>(fixed: Pick<StartFacts, K>): StartFacts[] => {
  const all: StartFacts[] = []
  for (const monitorOn of [true, false]) for (const opensOn of [null, 'light', 'rooms'] as const)
    for (const joining of [true, false]) for (const lightUsed of [true, false]) for (const phone of [true, false]) for (const browser of [true, false])
      all.push({ linkedAs: null, monitorOn, opensOn, joining, lightUsed, phone, browser, monitorOff: !monitorOn, ...fixed })
  return all
}

describe('which page a device opens on', () => {
  it('is always the light for a nursery, and when storage has no answer, whatever else is stored', () => {
    for (const linkedAs of ['nursery', 'unknown'] as const) {
      for (const facts of every({ linkedAs })) expect(startPage(facts)).toBe('light')
    }
  })

  it('is the light for a nursery that lost its link but kept its settings, unless somebody asked to join from it', () => {
    for (const facts of every({ linkedAs: null, monitorOn: true, joining: false })) expect(startPage(facts)).toBe('light')
    for (const facts of every({ linkedAs: null, joining: true })) expect(startPage(facts)).toBe('join')
  })

  it('is the rooms on a linked phone, and the light on an iPad or computer linked before anybody was asked', () => {
    const parent = { ...nothing, linkedAs: 'parent' as const, lightUsed: true }
    expect(startPage(parent)).toBe('rooms')
    expect(startPage({ ...parent, phone: false })).toBe('light')
    expect(startPage({ ...parent, phone: false, opensOn: 'rooms' })).toBe('rooms')
    expect(startPage({ ...parent, opensOn: 'light' })).toBe('light')
  })

  it('is the light on a phone linked as a parent’s whose monitor is on, until somebody chooses', () => {
    const both = { ...nothing, linkedAs: 'parent' as const, monitorOn: true }
    expect(startPage(both)).toBe('light')
    expect(startPage({ ...both, opensOn: 'rooms' })).toBe('rooms')
  })

  it('in a browser never asks: without a link it is the light, unless somebody chose to watch on a phone or asked to join', () => {
    for (const facts of every({ linkedAs: null, browser: true })) {
      expect(startPage(facts)).toBe(facts.joining ? 'join' : !facts.monitorOn && facts.opensOn === 'rooms' && facts.phone ? 'link' : 'light')
    }
  })

  it('answers the same in a browser as in the app for everything that is linked', () => {
    for (const linkedAs of ['nursery', 'parent', 'unknown'] as const) {
      for (const facts of every({ linkedAs, browser: true })) expect(startPage(facts)).toBe(startPage({ ...facts, browser: false }))
    }
  })

  it('without a link, in the app, asks a device that has nothing stored, and a phone whose monitor is off', () => {
    expect(startPage(nothing)).toBe('ask')
    expect(startPage({ ...nothing, lightUsed: true })).toBe('ask')
    expect(startPage({ ...nothing, lightUsed: true, opensOn: 'light' })).toBe('light')
    // An iPad, a phone whose settings are lost or damaged, and one whose monitor was on.
    expect(startPage({ ...nothing, lightUsed: true, phone: false })).toBe('light')
    expect(startPage({ ...nothing, lightUsed: true, monitorOff: false })).toBe('light')
    expect(startPage({ ...nothing, lightUsed: true, monitorOff: false, monitorOn: true })).toBe('light')
    expect(startPage({ ...nothing, opensOn: 'light' })).toBe('light')
    expect(startPage({ ...nothing, joining: true, lightUsed: true })).toBe('join')
  })

  it('remembers “Watch a room” on a phone, but not on an iPad a child may have tapped', () => {
    expect(startPage({ ...nothing, opensOn: 'rooms' })).toBe('link')
    expect(startPage({ ...nothing, opensOn: 'rooms', phone: false })).toBe('ask')
    expect(startPage({ ...nothing, opensOn: 'rooms', phone: false, lightUsed: true })).toBe('light')
  })
})

describe('what is stored', () => {
  it('reads without changing anything', () => {
    const storage = new MemoryStorage({ 'nightlight-settings': JSON.stringify({ version: 99, settings: { monitorEnabled: true } }) })
    const write = vi.spyOn(storage, 'setItem')
    expect(readMonitorOn(storage)).toBe(true)
    expect(readLightUsed(storage)).toBe(true)
    expect(readOpensOn(storage)).toBeNull()
    expect(write).not.toHaveBeenCalled()
  })

  it('takes damaged or missing storage as nothing', () => {
    expect(readMonitorOn(new MemoryStorage({ 'nightlight-settings': '{' }))).toBe(false)
    expect(readOpensOn(new MemoryStorage({ 'riselight-opens-on-v1': 'kitchen' }))).toBeNull()
    expect(readMonitorOn(null)).toBe(false)
    expect(readLightUsed(null)).toBe(false)
    expect(writeOpensOn(null, 'rooms')).toBe(false)
  })
})

it('tells a monitor that was switched off from settings that are lost, damaged or older', () => {
  const stored = (value: string) => readStoredSettings(new MemoryStorage({ 'nightlight-settings': value })).monitorOff
  expect(stored(JSON.stringify({ version: 3, settings: { monitorEnabled: false } }))).toBe(true)
  expect(stored(JSON.stringify({ version: 3, settings: { monitorEnabled: true } }))).toBe(false)
  expect(stored('{')).toBe(false)
  expect(readStoredSettings(new MemoryStorage()).monitorOff).toBe(false)
  expect(readStoredSettings(null).monitorOff).toBe(false)
})

describe('telling a phone from an iPad', () => {
  const mac = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15'
  it.each([
    ['iPhone', 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)', 5, 390, 844, true],
    ['iPhone asking for desktop pages', mac, 5, 390, 844, true],
    ['Android phone', 'Mozilla/5.0 (Linux; Android 15; Pixel 9) Mobile Safari/537.36', 5, 412, 915, true],
    ['iPad', mac, 5, 820, 1180, false],
    ['smallest iPad, older', 'Mozilla/5.0 (iPad; CPU OS 12_5 like Mac OS X) Mobile/15E148', 5, 768, 1024, false],
    ['Android tablet', 'Mozilla/5.0 (Linux; Android 15; Tab) Safari/537.36', 5, 800, 1280, false],
    ['Mac', mac, 0, 1440, 900, false]
  ])('%s', (_, userAgent, maxTouchPoints, width, height, phone) => {
    expect(isPhoneDevice({ userAgent, maxTouchPoints }, { width, height })).toBe(phone)
  })
})

// ---- The router's guard, with storage that answers, fails or hangs ----

const secure = vi.hoisted(() => ({ get: vi.fn() }))
const native = vi.hoisted(() => ({ on: false, renew: vi.fn(async () => undefined) }))
vi.mock('@aparajita/capacitor-secure-storage', () => ({
  KeychainAccess: { afterFirstUnlockThisDeviceOnly: 0 },
  SecureStorage: { setKeyPrefix: async () => undefined, setDefaultKeychainAccess: async () => undefined, get: secure.get, set: async () => undefined, remove: async () => undefined }
}))
vi.mock('@capacitor/core', () => ({ Capacitor: { getPlatform: () => native.on ? 'ios' : 'web', isNativePlatform: () => native.on } }))
vi.mock('../composables/useWakeAlarm', () => ({ renewWakeAlarms: native.renew }))

const NURSERY = { deviceId: 'pad', secret: 's', role: 'monitor', monitorId: 'm', householdId: 'h', displayName: 'Blue room' }
const PARENT = { ...NURSERY, deviceId: 'phone', role: 'owner' }
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)'

/** A page load of its own: the modules keep what they know for as long as the page is open. */
const open = async (path: string, query: Record<string, string> = {}, hash = '') => {
  vi.resetModules()
  const { useStartPage } = await import('../composables/useStartPage')
  const { joinLinkNotice } = await import('../utils/joinInvite')
  const { useMonitorCredential } = await import('../composables/useMonitorCredential')
  joinLinkNotice.value = false
  const start = useStartPage()
  const go = (to: string) => start.guard({ path: to, query: {}, hash: '' } as never)
  return { first: start.guard({ path, query, hash } as never), go, start, joinLinkNotice, credentials: useMonitorCredential() }
}
const linked = (credential: unknown) => secure.get.mockImplementation(async (key: string) => key.includes('credential') ? credential : null)

beforeEach(() => {
  vi.useRealTimers()
  localStorage.clear()
  sessionStorage.clear()
  native.on = false
  native.renew.mockClear()
  linked(null)
  Object.defineProperty(navigator, 'userAgent', { value: IPHONE, configurable: true })
})

describe('opening RiseLight', () => {
  it.each(['/', '/monitor/', '/monitor', '/link/', '/start/', '/join/'])('a nursery opened at %s ends on its light', async path => {
    linked(NURSERY)
    localStorage.setItem('riselight-opens-on-v1', 'rooms')
    const { first, go } = await open(path)
    expect(await first).toBe(path === '/' ? null : '/')
    for (const later of ['/monitor/', '/link/', '/start/', '/join/']) expect(await go(later)).toBe('/')
    expect(await go('/')).toBeNull()
  })

  it('says over the light that an invitation opened on a nursery was not used', async () => {
    linked(NURSERY)
    const { first, joinLinkNotice } = await open('/join/', {}, `#i=${'t'.repeat(43)}`)
    expect(await first).toBe('/')
    expect(joinLinkNotice.value).toBe(true)
  })

  it.each(['/', '/monitor/', '/link/', '/start/'])('storage that can’t be read ends on the light, from %s', async path => {
    secure.get.mockRejectedValue(new Error('locked'))
    localStorage.setItem('riselight-opens-on-v1', 'rooms')
    expect(await (await open(path)).first).toBe(path === '/' ? null : '/')
  })

  it('a nursery whose storage opens later finds itself, without a tap', async () => {
    vi.useFakeTimers()
    secure.get.mockRejectedValue(new Error('locked'))
    const { first, credentials } = await open('/')
    await vi.advanceTimersByTimeAsync(1_000)
    expect(await first).toBeNull()
    expect(credentials.credential.value).toBeNull()
    await vi.advanceTimersByTimeAsync(20_000)
    expect(credentials.credential.value).toBeNull()
    linked(NURSERY)
    await vi.advanceTimersByTimeAsync(6_000)
    expect(credentials.credential.value?.deviceId).toBe('pad')
    expect(credentials.error.value).toBeNull()
  })

  it('storage that never answers brings the light on within two seconds, but keeps the rooms’ own address', async () => {
    vi.useFakeTimers()
    secure.get.mockReturnValue(new Promise(() => undefined))
    localStorage.setItem('riselight-opens-on-v1', 'rooms')
    const plain = (await open('/start/')).first
    await vi.advanceTimersByTimeAsync(2_000)
    expect(await plain).toBe('/')
    const rooms = (await open('/monitor/')).first
    await vi.advanceTimersByTimeAsync(2_000)
    expect(await rooms).toBeNull()
  })

  it('a nursery that lost its link but kept its settings stays on the light, also from /monitor', async () => {
    localStorage.setItem('nightlight-settings', JSON.stringify({ version: 3, settings: { monitorEnabled: true } }))
    expect(await (await open('/')).first).toBeNull()
    expect(await (await open('/monitor/')).first).toBe('/')
    // Somebody scanned a code with it.
    expect(await (await open('/monitor/', { invite: 'x' })).first).toBeNull()
  })

  it('a linked phone opens on its rooms, and the app keeps the light’s notifications going', async () => {
    vi.useFakeTimers()
    linked(PARENT)
    expect(await (await open('/')).first).toBe('/monitor/')
    await vi.advanceTimersByTimeAsync(10_000)
    expect(native.renew).not.toHaveBeenCalled()
    native.on = true
    expect(await (await open('/')).first).toBe('/monitor/')
    await vi.advanceTimersByTimeAsync(10_000)
    await vi.waitFor(() => expect(native.renew).toHaveBeenCalledTimes(1))
  })

  it.each(['/', '/start/', '/link/', '/monitor/'])('in the app, a phone that chose its light instead of linking opens on it from %s', async path => {
    native.on = true
    localStorage.setItem('riselight-opens-on-v1', 'light')
    const { first, go } = await open(path)
    expect(await first).toBe(path === '/' ? null : '/')
    // Its Settings still lead to linking it.
    expect(await go('/link/')).toBeNull()
    expect(await (await open('/monitor/', { invite: 'x' })).first).toBeNull()
  })

  it.each(['/', '/start/', '/link/', '/monitor/'])('storage of the page that can’t be read ends on the light from %s, though the app’s own answers', async path => {
    const locked = lockStorage()
    try {
      expect(await (await open(path)).first).toBe(path === '/' ? null : '/')
      linked(NURSERY)
      expect(await (await open(path)).first).toBe(path === '/' ? null : '/')
    } finally {
      locked.open()
    }
  })

  it('a phone put on the light for this visit stays there through a reload', async () => {
    linked(PARENT)
    const { first, go } = await open('/')
    await first
    expect(await go('/')).toBeNull()
    expect(await (await open('/')).first).toBeNull()
    // Back at its rooms, that visit is over.
    const again = await open('/monitor/')
    expect(await again.first).toBeNull()
    expect(await (await open('/')).first).toBe('/monitor/')
  })

  it('an iPad linked as a parent’s before this keeps opening on the light', async () => {
    linked(PARENT)
    Object.defineProperty(navigator, 'userAgent', { value: 'Mozilla/5.0 (iPad; CPU OS 16_0 like Mac OS X)', configurable: true })
    expect(await (await open('/')).first).toBeNull()
    expect(await (await open('/monitor/')).first).toBeNull()
  })

  it('a new visitor in a browser gets the light, also at the address of the question', async () => {
    expect(await (await open('/')).first).toBeNull()
    expect(await (await open('/start/')).first).toBe('/')
  })

  it.each([null, 'light'])('the addresses for watching lead a browser that isn’t linked to joining (it opens on: %s), and back to the light if nobody is there', async opensOn => {
    for (const device of [IPHONE, 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)']) {
      Object.defineProperty(navigator, 'userAgent', { value: device, configurable: true })
      localStorage.setItem('riselight-onboarded', '1')
      if (opensOn) localStorage.setItem('riselight-opens-on-v1', opensOn)
      for (const [path, next] of [['/monitor/', '/link/'], ['/link/', null]] as const) {
        const { first, start } = await open(path)
        expect(await first).toBe(next)
        expect(start.unknownDevice.value).toBe(true)
      }
    }
  })

  it('in the app, an unknown device is asked, and one at /monitor is told how to link, and watched for being left alone', async () => {
    native.on = true
    expect(await (await open('/')).first).toBe('/start/')
    const { first, start } = await open('/monitor/')
    expect(await first).toBe('/link/')
    expect(start.unknownDevice.value).toBe(true)
    const invited = await open('/monitor/', { invite: 'x' })
    await invited.first
    expect(invited.start.unknownDevice.value).toBe(false)
  })

  it('a request that waits for approval is found again, until it has run out', async () => {
    const request = (expiresAt: string) => ({ requestId: 'r', secret: 's', fingerprint: '1', inviterName: null, forOwnPhone: true, expiresAt })
    secure.get.mockImplementation(async (key: string) => key.includes('pending') ? request(new Date(Date.now() + 60_000).toISOString()) : null)
    expect(await (await open('/')).first).toBe('/join/')
    // Also where the phone's own monitor was left on.
    localStorage.setItem('nightlight-settings', JSON.stringify({ version: 3, settings: { monitorEnabled: true } }))
    for (const path of ['/', '/start/', '/link/', '/monitor/']) expect(await (await open(path)).first).toBe('/join/')
    localStorage.clear()
    secure.get.mockImplementation(async (key: string) => key.includes('pending') ? request(new Date(Date.now() - 60_000).toISOString()) : null)
    localStorage.setItem('riselight-onboarded', '1')
    expect(await (await open('/')).first).toBeNull()
  })

  it('a phone in a browser that used the light opens on it, and on its rooms once linked', async () => {
    localStorage.setItem('nightlight-settings', JSON.stringify({ version: 3, settings: { monitorEnabled: false } }))
    const { first, credentials } = await open('/')
    expect(await first).toBeNull()
    await credentials.save(PARENT as never)
    linked(PARENT)
    expect(await (await open('/')).first).toBe('/monitor/')
  })

  describe('in the app, a phone that used the light, never chose, and isn’t linked', () => {
    beforeEach(() => { native.on = true })
    const settings = (value: string) => localStorage.setItem('nightlight-settings', value)
    const used = () => { settings(JSON.stringify({ version: 3, settings: { monitorEnabled: false } })); localStorage.setItem('riselight-onboarded', '1') }

    it('is asked, and opens on its rooms once linked', async () => {
      used()
      const { first, credentials } = await open('/')
      expect(await first).toBe('/start/')
      expect(await (await open('/monitor/')).first).toBe('/link/')
      await credentials.save(PARENT as never)
      linked(PARENT)
      expect(await (await open('/')).first).toBe('/monitor/')
    })

    it('stays on the light it went to when left alone, also through a reload, and is asked on the next visit', async () => {
      used()
      const { first, go } = await open('/')
      await first
      expect(await go('/')).toBeNull()
      expect(await (await open('/')).first).toBeNull()
      sessionStorage.clear()
      expect(await (await open('/')).first).toBe('/start/')
    })

    it.each(['{', '{}', JSON.stringify({ version: 3, settings: { monitorEnabled: true } })])('stays on the light when its settings read %s', async value => {
      used()
      settings(value)
      expect(await (await open('/')).first).toBeNull()
    })

    it('is an iPad: nothing changes', async () => {
      Object.defineProperty(navigator, 'userAgent', { value: 'Mozilla/5.0 (iPad; CPU OS 16_0 like Mac OS X)', configurable: true })
      used()
      expect(await (await open('/')).first).toBeNull()
    })
  })

  it('linking says what the device opens on from then on', async () => {
    const { first, credentials } = await open('/link/')
    await first
    await credentials.save(PARENT as never)
    expect(readOpensOn(localStorage)).toBe('rooms')
    localStorage.setItem('riselight-opens-on-v1', 'rooms')
    const nursery = await open('/')
    await nursery.first
    await nursery.credentials.save(NURSERY as never)
    expect(readOpensOn(localStorage)).toBe('light')
  })
})
