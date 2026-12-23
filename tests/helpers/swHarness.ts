import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

// Runs public/sw.js in a sandbox with in-memory caches and a scripted fetch.
type FakeResponse = { ok: boolean; status: number; redirected?: boolean; body: string; clone: () => FakeResponse }

export const response = (body: string, status = 200, redirected = false): FakeResponse => {
  const make = (): FakeResponse => ({ ok: status >= 200 && status < 300, status, redirected, body, clone: make })
  return make()
}

export const loadServiceWorker = (network: (url: string) => Promise<FakeResponse>, seed: Record<string, Record<string, FakeResponse>> = {}) => {
  // Named caches, like Cache Storage. `seed` stands in for caches an older
  // worker left behind.
  const caches = new Map<string, Map<string, FakeResponse>>()
  const named = (name: string) => {
    if (!caches.has(name)) caches.set(name, new Map())
    return caches.get(name)!
  }
  const listeners = new Map<string, (event: unknown) => void>()
  const pending: Promise<unknown>[] = []
  const origin = 'https://riselight.test'
  const key = (request: string | { url: string }) => new URL(typeof request === 'string' ? request : request.url, origin).href

  for (const [name, entries] of Object.entries(seed)) {
    for (const [path, value] of Object.entries(entries)) named(name).set(key(path), value)
  }
  const cacheFor = (store: Map<string, FakeResponse>) => ({
    put: async (request: string | { url: string }, value: FakeResponse) => { store.set(key(request), value) },
    match: async (request: string | { url: string }) => store.get(key(request)),
    addAll: async (urls: string[]) => {
      // Like the real Cache API: duplicate requests reject the whole batch.
      if (new Set(urls.map(key)).size !== urls.length) {
        throw new Error('InvalidStateError: duplicate requests')
      }
      for (const url of urls) {
        store.set(key(url), await network(key(url)))
      }
    }
  })
  const cacheStorage = {
    open: async (name: string) => cacheFor(named(name)),
    match: async (request: string | { url: string }) => {
      for (const store of caches.values()) {
        const hit = store.get(key(request))
        if (hit) return hit
      }
      return undefined
    },
    keys: async () => [...caches.keys()],
    delete: async (name: string) => caches.delete(name)
  }

  const self = {
    location: { origin },
    addEventListener: (type: string, handler: (event: unknown) => void) => listeners.set(type, handler),
    skipWaiting: async () => {},
    clients: { claim: async () => {} }
  }

  runInNewContext(readFileSync('public/sw.js', 'utf8'), {
    self,
    caches: cacheStorage,
    fetch: (request: string | { url: string }) => network(key(request)),
    URL,
    Promise
  })

  const settle = async () => {
    while (pending.length) {
      await pending.shift()
    }
    await new Promise(resolve => setTimeout(resolve, 0))
  }

  const navigate = async (path: string): Promise<FakeResponse | undefined> => {
    let result: Promise<FakeResponse | undefined> | undefined
    listeners.get('fetch')!({
      request: { method: 'GET', mode: 'navigate', url: key(path) },
      respondWith: (value: Promise<FakeResponse | undefined>) => { result = value }
    })
    const value = await result
    await settle()
    return value
  }

  // A same-origin GET from the page. `handled` is false when the worker let
  // it go straight to the network (it never called respondWith).
  const request = async (path: string, headers: Record<string, string> = {}) => {
    let result: Promise<FakeResponse | undefined> | undefined
    const lower = new Map(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]))
    listeners.get('fetch')!({
      request: { method: 'GET', mode: 'cors', url: key(path), headers: { has: (name: string) => lower.has(name.toLowerCase()) } },
      respondWith: (value: Promise<FakeResponse | undefined>) => { result = value }
    })
    const handled = result !== undefined
    const value = await result
    await settle()
    return { handled, response: value }
  }

  const activate = async () => {
    listeners.get('activate')?.({ waitUntil: (value: Promise<unknown>) => pending.push(value) })
    await settle()
  }

  /** Whether any cache holds `path`. */
  const cached = (path: string): boolean => [...caches.values()].some(store => store.has(key(path)))

  const message = async (data: unknown) => {
    listeners.get('message')?.({ data, waitUntil: (value: Promise<unknown>) => pending.push(value) })
    await settle()
  }

  return { caches, cached, navigate, request, activate, message, key }
}
