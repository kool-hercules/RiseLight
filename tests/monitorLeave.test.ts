import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The web build of secure storage is plain localStorage; this stands in for it.
const secure = vi.hoisted(() => ({
  items: new Map<string, unknown>(),
  failRemove: false,
  /** How many reads fail from now on, and how. */
  failReads: 0,
  failWith: new Error('storage locked') as Error & { code?: string },
  platform: 'web'
}))
vi.mock('@aparajita/capacitor-secure-storage', () => ({
  KeychainAccess: { afterFirstUnlockThisDeviceOnly: 0 },
  SecureStorage: {
    setKeyPrefix: vi.fn(async () => undefined),
    setDefaultKeychainAccess: vi.fn(async () => undefined),
    get: vi.fn(async (key: string) => {
      if (secure.failReads-- > 0) throw secure.failWith
      return secure.items.get(key) ?? null
    }),
    set: vi.fn(async (key: string, value: unknown) => { secure.items.set(key, value) }),
    remove: vi.fn(async (key: string) => {
      if (secure.failRemove) throw new Error('storage locked')
      secure.items.delete(key)
    })
  }
}))
vi.mock('@capacitor/core', () => ({ Capacitor: { getPlatform: () => secure.platform } }))

import { useMonitorCredential } from '../composables/useMonitorCredential'
import { isMonitorApiPath, purgeCachedMonitorResponses } from '../utils/monitorCache'

const origin = 'https://riselight.test'

// A minimal Cache Storage: named caches of URL -> body.
const fakeCacheStorage = (seed: Record<string, string[]>) => {
  const stores = new Map(Object.entries(seed).map(([name, paths]) => [name, new Set(paths.map(path => new URL(path, origin).href))]))
  return {
    stores,
    storage: {
      keys: async () => [...stores.keys()],
      open: async (name: string) => {
        const store = stores.get(name)!
        return {
          keys: async () => [...store].map(url => ({ url })),
          delete: async (request: { url: string }) => store.delete(request.url)
        }
      }
    }
  }
}

const credential = {
  deviceId: 'phone',
  secret: 'device-secret',
  role: 'viewer' as const,
  monitorId: 'm',
  householdId: 'h',
  displayName: 'Parent iPhone'
}

describe('purging cached monitor responses', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('removes every API response from every cache and keeps the app shell and build files', async () => {
    const { stores, storage } = fakeCacheStorage({
      'riselight-v4': ['/', '/_nuxt/entry.abc.js', '/pairing-requests/abc', '/family-devices', '/.netlify/functions/media-token'],
      'riselight-v5': ['/', '/icons/icon-192.png', '/family-devices']
    })
    vi.stubGlobal('caches', storage)

    await purgeCachedMonitorResponses()

    const left = [...stores.values()].flatMap(store => [...store]).map(url => new URL(url).pathname)
    expect(left.filter(isMonitorApiPath)).toEqual([])
    expect(left).toEqual(['/', '/_nuxt/entry.abc.js', '/', '/icons/icon-192.png'])
  })

  it('does nothing, and does not throw, without Cache Storage or when it fails', async () => {
    vi.stubGlobal('caches', undefined)
    await expect(purgeCachedMonitorResponses()).resolves.toBeUndefined()
    vi.stubGlobal('caches', { keys: async () => { throw new Error('SecurityError') } })
    await expect(purgeCachedMonitorResponses()).resolves.toBeUndefined()
  })
})

describe('forgetting this device (Leave this family)', () => {
  beforeEach(() => {
    secure.items.clear()
    secure.failRemove = false
  })
  afterEach(() => vi.unstubAllGlobals())

  it('removes the stored secret and every cached API response that could hold it', async () => {
    const { stores, storage } = fakeCacheStorage({ 'riselight-v4': ['/', '/pairing-requests/abc'] })
    vi.stubGlobal('caches', storage)
    const credentials = useMonitorCredential()
    await credentials.save(credential)
    expect(secure.items.size).toBe(1)

    await credentials.clear()

    expect(secure.items.size).toBe(0)
    expect(credentials.credential.value).toBeNull()
    expect([...stores.get('riselight-v4')!]).toEqual([`${origin}/`])
  })

  it('still purges the caches if removing the secret fails, keeps the credential it could not remove, and says so', async () => {
    const { stores, storage } = fakeCacheStorage({ 'riselight-v4': ['/pairing-requests/abc'] })
    vi.stubGlobal('caches', storage)
    const credentials = useMonitorCredential()
    await credentials.save(credential)
    secure.failRemove = true

    await expect(credentials.clear()).rejects.toThrow('storage locked')

    expect(credentials.credential.value).toEqual(credential)
    expect(stores.get('riselight-v4')!.size).toBe(0)
  })
})

describe('a family this device is already in', () => {
  const other = { ...credential, deviceId: 'other', householdId: 'other-family' }
  const KEY = 'riselight-monitor-credential-v1'
  beforeEach(async () => {
    secure.failRemove = false
    await useMonitorCredential().clear()
  })

  it('is never replaced by an approval for another one, even when another tab joined it', async () => {
    const credentials = useMonitorCredential()
    secure.items.set(KEY, credential)
    expect(credentials.credential.value).toBeNull()

    await expect(credentials.save(other)).rejects.toThrow('already in a family')

    expect(secure.items.get(KEY)).toEqual(credential)
    expect(credentials.credential.value).toEqual(credential)
  })

  it('can still move this same device, as a nursery that joins a family does', async () => {
    const credentials = useMonitorCredential()
    await credentials.save(credential)
    await credentials.save({ ...credential, householdId: 'new', monitorId: 'new-room' })
    expect(secure.items.get(KEY)).toMatchObject({ deviceId: 'phone', householdId: 'new' })
  })

  it('is noticed on asking again', async () => {
    const credentials = useMonitorCredential()
    expect(await credentials.recheck()).toBe(false)
    secure.items.set(KEY, credential)
    expect(await credentials.recheck()).toBe(true)
    expect(credentials.credential.value).toEqual(credential)
  })

  it('is not dropped by leaving in a tab that still holds the one before it', async () => {
    const credentials = useMonitorCredential()
    await credentials.save(credential)
    secure.items.set(KEY, other)

    await expect(credentials.clear()).rejects.toThrow('already in a family')

    expect(secure.items.get(KEY)).toEqual(other)
    expect(credentials.credential.value).toEqual(other)
    // Asked again, now that this page shows that family, it does leave it.
    await credentials.clear()
    expect(secure.items.size).toBe(0)
  })

  describe('that cannot be read', () => {
    beforeEach(() => { secure.failWith = Object.assign(new Error('storage locked'), { code: 'osError' }) })
    afterEach(() => { secure.failReads = 0; secure.platform = 'web' })

    it('is not overwritten', async () => {
      const credentials = useMonitorCredential()
      secure.items.set(KEY, credential)
      secure.failReads = 99
      await expect(credentials.recheck()).rejects.toThrow('Could not read')
      await expect(credentials.save(other)).rejects.toThrow('Could not read')
      expect(secure.items.get(KEY)).toEqual(credential)
      // Readable again: nothing was lost.
      secure.failReads = 0
      expect(await credentials.recheck()).toBe(true)
    })

    it('is found on trying again after a passing fault', async () => {
      secure.items.set(KEY, credential)
      secure.failReads = 2
      await expect(useMonitorCredential().save(other)).rejects.toThrow('already in a family')
    })

    it.each([['damaged', 'web', 'invalidData'], ['locked for good on Android', 'android', 'osError']])('locks nobody out when it is %s', async (_what, platform, code) => {
      secure.platform = platform
      secure.failWith = Object.assign(new Error('unreadable'), { code })
      secure.items.set(KEY, credential)
      secure.failReads = 99
      await useMonitorCredential().save(other)
      expect(secure.items.get(KEY)).toEqual(other)
    })
  })
})
