import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The web build of secure storage is plain localStorage; this stands in for it.
const secure = vi.hoisted(() => ({
  items: new Map<string, unknown>(),
  failRemove: false
}))
vi.mock('@aparajita/capacitor-secure-storage', () => ({
  KeychainAccess: { afterFirstUnlockThisDeviceOnly: 0 },
  SecureStorage: {
    setKeyPrefix: vi.fn(async () => undefined),
    setDefaultKeychainAccess: vi.fn(async () => undefined),
    get: vi.fn(async (key: string) => secure.items.get(key) ?? null),
    set: vi.fn(async (key: string, value: unknown) => { secure.items.set(key, value) }),
    remove: vi.fn(async (key: string) => {
      if (secure.failRemove) throw new Error('storage locked')
      secure.items.delete(key)
    })
  }
}))
vi.mock('@capacitor/core', () => ({ Capacitor: { getPlatform: () => 'web' } }))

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
