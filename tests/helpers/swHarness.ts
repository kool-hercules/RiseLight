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

export const loadServiceWorker = (network: Network, seed: Record<string, Record<string, Response>> = {}, { locks = true, full = false } = {}) => {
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
  const log: unknown[][] = []
  // What holds the lock, and everything waiting for it.
  let queue: Promise<unknown> = Promise.resolve()

  for (const [name, entries] of Object.entries(seed)) {
    for (const [path, value] of Object.entries(entries)) named(name).set(key(path), value)
  }
  const cacheFor = (store: Map<string, Response>) => ({
    put: async (request: string | { url: string }, value: Response) => {
      if (full) throw new DOMException('No room', 'QuotaExceededError')
      store.set(key(request), value)
    },
    match: async (request: string | { url: string }) => store.get(key(request))?.clone(),
    keys: async () => [...store.keys()].map(url => ({ url })),
    delete: async (request: { url: string }) => store.delete(key(request))
  })
  const cacheStorage = {
    has: async (name: string) => caches.has(name),
    open: async (name: string) => cacheFor(named(name)),
    match: async (request: string | { url: string }) => [...caches.values()].find(store => store.has(key(request)))?.get(key(request))?.clone(),
    keys: async () => [...caches.keys()],
    delete: async (name: string) => caches.delete(name)
  }

  let tookOver = false
  const self = {
    location: { origin },
    navigator: locks
      ? { locks: { request: (_name: string, _options: object, job: () => Promise<unknown>) => {
          const done = queue.then(job)
          queue = done.catch(() => undefined)
          return done
        } } }
      : {},
    addEventListener: (type: string, handler: (event: unknown) => void) => listeners.set(type, handler),
    skipWaiting: async () => { tookOver = true },
    clients: {
      claim: async () => {},
      matchAll: async () => pages.map(id => ({ id }))
    }
  }

  runInNewContext(readFileSync('public/sw.js', 'utf8'), {
    self,
    caches: cacheStorage,
    // A request that is given up fails, as in a browser.
    fetch: (request: string | { url: string }, { signal }: { signal?: AbortSignal } = {}) => Promise.race([
      network(key(request).slice(origin.length)),
      new Promise((_, reject) => signal?.addEventListener('abort', () => reject(signal.reason)))
    ]),
    // A hundred times as fast.
    setTimeout: (job: () => void, ms: number) => setTimeout(job, ms / 100).unref(),
    clearTimeout,
    AbortController,
    console: { warn: (...said: unknown[]) => { log.push(said) } },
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

  const fire = async (type: 'install' | 'activate') => {
    listeners.get(type)!({ waitUntil })
    await settle()
  }

  /** Installs the worker, lets it take over, and waits for the save that it starts then. */
  const start = async () => {
    await fire('install')
    await fire('activate')
    await queue
  }

  /** With these pages open, one of them says what it has loaded. */
  const pageSays = async (open: string[], id: string, urls: string[]) => {
    pages = open
    listeners.get('message')!({ data: { type: 'cache-urls', urls: urls.map(key) }, source: { id }, waitUntil })
    await settle()
  }

  /** Whether any cache holds `path`. */
  const cached = (path: string): boolean => [...caches.values()].some(store => store.has(key(path)))

  return { caches, cached, navigate, request, start, fire, pageSays, log, tookOver: () => tookOver, key }
}
