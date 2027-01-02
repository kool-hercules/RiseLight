import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

// Runs public/sw.js in a sandbox with in-memory caches and a scripted fetch.
// What real browsers do with it through a deploy is in e2e/offlineUpdate.spec.ts.
type Network = (path: string) => Promise<Response>

export const response = (body: string, { status = 200, redirected = false, type = 'text/html' } = {}): Response => {
  const made = new Response(body, { status, headers: { 'content-type': type } })
  Object.defineProperty(made, 'redirected', { value: redirected })
  return made
}

/** A site with one build, as its host answers: anything it has not got is the start page. */
export const build = (id: string, files: string[]): Network => async path => {
  if (path === '/offline-files.json') return response(JSON.stringify({ build: id, files }), { type: 'application/json' })
  if (files.includes(path) || path.startsWith('/icon') || path === '/manifest.webmanifest' || path === '/apple-touch-icon.png') return response(`${id} ${path}`, { type: 'text/plain' })
  return response(`start page of ${id}`)
}

export const loadServiceWorker = (network: Network, seed: Record<string, Record<string, Response>> = {}, { locks = true, active = false } = {}) => {
  // Named caches, like Cache Storage. `seed` stands in for caches an older
  // worker left behind.
  const caches = new Map<string, Map<string, Response>>()
  const named = (name: string) => {
    if (!caches.has(name)) caches.set(name, new Map())
    return caches.get(name)!
  }
  const listeners = new Map<string, (event: unknown) => void>()
  const pending: Promise<unknown>[] = []
  const origin = 'https://riselight.test'
  const key = (request: string | { url: string }) => new URL(typeof request === 'string' ? request : request.url, origin).href
  let pages: string[] = []
  /** Pages that open later, one each time the worker looks. */
  const opening: string[] = []

  for (const [name, entries] of Object.entries(seed)) {
    for (const [path, value] of Object.entries(entries)) named(name).set(key(path), value)
  }
  const cacheFor = (store: Map<string, Response>) => ({
    put: async (request: string | { url: string }, value: Response) => { store.set(key(request), value) },
    match: async (request: string | { url: string }) => store.get(key(request))?.clone(),
    keys: async () => [...store.keys()].map(url => ({ url })),
    delete: async (request: { url: string }) => store.delete(key(request))
  })
  const cacheStorage = {
    open: async (name: string) => cacheFor(named(name)),
    match: async (request: string | { url: string }) => [...caches.values()].find(store => store.has(key(request)))?.get(key(request))?.clone(),
    keys: async () => [...caches.keys()],
    delete: async (name: string) => caches.delete(name)
  }

  let tookOver = false
  const self = {
    location: { origin },
    registration: { active: active ? {} : null },
    navigator: locks ? { locks: { request: (_name: string, job: () => Promise<unknown>) => job() } } : {},
    addEventListener: (type: string, handler: (event: unknown) => void) => listeners.set(type, handler),
    skipWaiting: async () => { tookOver = true },
    clients: {
      claim: async () => {},
      matchAll: async () => {
        const open = pages.map(id => ({ id }))
        if (opening.length) pages = [opening.shift()!]
        return open
      }
    }
  }

  runInNewContext(readFileSync('public/sw.js', 'utf8'), {
    self,
    caches: cacheStorage,
    fetch: (request: string | { url: string }) => network(key(request).slice(origin.length)),
    setTimeout: (job: () => void, ms: number) => { setTimeout(job, ms / 100).unref() },
    Response,
    URL
  })

  const waitUntil = (value: Promise<unknown>) => pending.push(value)
  const settle = async () => {
    while (pending.length) await pending.shift()
  }

  const ask = async (request: object): Promise<{ handled: boolean; response: Response | undefined }> => {
    let result: Promise<Response | undefined> | undefined
    listeners.get('fetch')!({ request, waitUntil, respondWith: (value: Promise<Response | undefined>) => { result = value } })
    const handled = result !== undefined
    const value = await result
    await settle()
    return { handled, response: value }
  }

  const navigate = async (path: string) => (await ask({ method: 'GET', mode: 'navigate', url: key(path) })).response

  // A same-origin GET from the page. `handled` is false when the worker let
  // it go straight to the network (it never called respondWith).
  const request = (path: string, headers: Record<string, string> = {}) => {
    const names = new Set(Object.keys(headers).map(name => name.toLowerCase()))
    return ask({ method: 'GET', mode: 'cors', url: key(path), headers: { has: (name: string) => names.has(name.toLowerCase()) } })
  }

  /** Whether the worker took over; false when its install failed, as the browser then keeps the older one. */
  const install = async (reloads: string[] = []): Promise<boolean> => {
    opening.push(...reloads)
    listeners.get('install')!({ waitUntil })
    await settle().catch(() => undefined)
    return tookOver
  }

  const activate = async () => {
    listeners.get('activate')!({ waitUntil })
    await settle()
  }

  /** With these pages open, one of them says what it has loaded. */
  const pageSays = async (open: string[], id: string, urls: string[]) => {
    pages = open
    listeners.get('message')!({ data: { type: 'cache-urls', urls: urls.map(key) }, source: { id }, waitUntil })
    await settle()
  }

  /** Whether any cache holds `path`. */
  const cached = (path: string): boolean => [...caches.values()].some(store => store.has(key(path)))

  return { caches, cached, navigate, request, install, activate, pageSays, opening, tookOver: () => tookOver, key }
}
