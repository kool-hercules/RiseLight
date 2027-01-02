// A small offline app-shell service worker. RiseLight is a bedside device: it
// must keep glowing through the night even if Wi-Fi drops, so once the app has
// been opened online it should launch and run fully offline.
//
// One cache holds whole builds. `save` keeps the newest one: first every build
// file the site lists (scripts/offline-files.mjs), and only then its start page.
// So the saved start page always has all its files, and a save that stops
// halfway leaves the older page and its files as they were.
//
//   • Navigations → save the newest build, then open the saved start page. Slow
//     or failed: the older saved page opens, and the next launch tries again.
//   • Build files (/_nuxt/, a new name for every change) → from the cache, else
//     the network.
//   • Other static files on an allow-list (icons, manifest, sounds) → from the
//     network, else the cache.
//   • Everything else, above all the monitor API → not handled at all, so the
//     browser goes to the network. API responses carry device secrets (an
//     approved GET /pairing-requests/:id returns the new device's secret) and
//     family data. The Cache API ignores `cache-control: no-store`, so anything
//     stored here would outlive "Leave this family" and be served stale offline.
//     Only `save` writes to the cache, and only files of the build.
//
// A new build needs no new CACHE_VERSION: a new name would leave open pages
// without their files.

const CACHE_VERSION = 'riselight-v6'
// The worker before this one kept its files here. Pages it opened still need them.
const PREVIOUS_CACHE = 'riselight-v5'
const BUILD_LIST = '/offline-files.json'
/** A note in the cache for each open page: the build files it has loaded. */
const OPEN_PAGE = '/open-page'
const BUILD_FILE = /^\/_nuxt\/(?!builds\/latest\.json$)/
/** A launch waits this long for the network and a new build, then opens the saved one. */
const LAUNCH_LIMIT_MS = 4_000
const SETTLED_MS = 2_000
// Saved with a build when they can be; the light starts without them.
const CORE_SHELL_URLS = [
  '/',
  '/manifest.webmanifest',
  '/icon.svg',
  '/favicon.ico',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/apple-touch-icon.png'
]

// The monitor API routes (netlify.toml redirects) and the functions behind
// them. Keep in step with utils/monitorCache.ts; tests/serviceWorker.test.ts
// checks both against netlify.toml.
const MONITOR_API = /^\/(?:\.netlify\/|(?:monitor-bootstrap|pairing-invites|pairing-requests|family-devices|family-invites|media-token|connection-ticket|connection-check|direct-grant|direct-access|room-control|nurseries|nursery-claims|account|account-sign-in|sign-in\/callback)(?:\/|$))/
const SECRET_HEADERS = ['authorization', 'x-pairing-device-secret']
const STATIC_PREFIXES = ['/_nuxt/', '/icons/', '/sounds/']
const STATIC_FILES = new Set(CORE_SHELL_URLS.filter(path => path !== '/').concat(['/icon-maskable.svg']))

const isStaticAsset = pathname => STATIC_FILES.has(pathname) || STATIC_PREFIXES.some(prefix => pathname.startsWith(prefix))

const isHtml = response => (response.headers.get('content-type') ?? '').includes('text/html')

// Netlify answers a missing file with the start page and a 200.
const download = async path => {
  const response = await fetch(path, { cache: 'no-cache' })
  if (response.status !== 200 || response.redirected || isHtml(response) !== (path === '/')) {
    throw new Error(`Not saved: ${path}`)
  }
  return response
}

// One at a time, across the old and the new worker: tidying must not remove
// what a save just stored. A browser without locks saves, and never tidies.
const { locks } = self.navigator
const alone = job => locks ? locks.request(CACHE_VERSION, job) : job()

/** Keeps the newest build, whole. Rejects, with the older one still in place, when anything is missing. */
const save = () => alone(async () => {
  const list = await download(BUILD_LIST)
  const { build, files } = await list.clone().json()
  const cache = await caches.open(CACHE_VERSION)
  await Promise.all(files.map(async file => {
    if (!(await cache.match(file))) await cache.put(file, await download(file))
  }))
  if ((await (await cache.match('/'))?.text())?.includes(build)) return

  const page = await download('/')
  // Another deploy may have landed since the list.
  if (!(await page.clone().text()).includes(build)) throw new Error('The start page is of another build')
  await Promise.all(CORE_SHELL_URLS.filter(path => path !== '/').map(path =>
    download(path).then(response => cache.put(path, response)).catch(() => undefined)))
  await cache.put(`${BUILD_LIST}?${build}`, list)
  await cache.put('/', page)
})

/** Notes what a page has loaded, then removes what neither the saved start page nor an open page needs. Unsure about one page, it removes nothing. */
const tidy = (id, loaded) => alone(async () => {
  const cache = await caches.open(CACHE_VERSION)
  await cache.put(`${OPEN_PAGE}?${id}`, new Response(JSON.stringify(loaded)))
  const pages = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
  const notes = pages.map(page => `${OPEN_PAGE}?${page.id}`)
  const open = await Promise.all(notes.map(async note => (await cache.match(note))?.json()))
  const start = await (await cache.match('/'))?.text()
  const pathOf = request => request.url.slice(self.location.origin.length)
  const saved = await cache.keys()
  const needed = new Set([...CORE_SHELL_URLS, ...notes])
  const known = new Set()
  for (const request of saved.filter(request => pathOf(request).startsWith(`${BUILD_LIST}?`))) {
    const { build, files } = await (await cache.match(request)).json()
    const users = open.filter(loaded => loaded?.every(path => files.includes(path)))
    if (!users.length && !start?.includes(build)) continue
    users.forEach(user => known.add(user))
    for (const path of [pathOf(request), ...files]) needed.add(path)
  }
  if (!open.every(loaded => known.has(loaded))) return
  await Promise.all(saved.filter(request => !needed.has(pathOf(request))).map(request => cache.delete(request)))
  await caches.delete(PREVIOUS_CACHE)
})

const savedFile = async request => {
  const cache = await caches.open(CACHE_VERSION)
  return (await cache.match(request, { ignoreVary: true })) ?? caches.match(request, { ignoreVary: true })
}

const launch = async (request, saving) => {
  const limit = new Promise(resolve => setTimeout(resolve, LAUNCH_LIMIT_MS))
  const response = await Promise.race([fetch(request).catch(() => undefined), limit])
  // An error, a redirect or a file of its own is not the app: show it as it is.
  if (response && (!response.ok || response.redirected || !isHtml(response))) return response
  if (response) await Promise.race([saving, limit])
  const page = await (await caches.open(CACHE_VERSION)).match('/')
  return page ?? response ?? fetch(request)
}

/** No page has just opened: one that is loading while another worker takes over can lose its files (WebKit). */
const settled = async () => {
  const openPages = async () => (await self.clients.matchAll({ type: 'window', includeUncontrolled: true })).map(page => page.id).sort().join()
  let before
  let now = await openPages()
  while (now !== before) {
    before = now
    await new Promise(resolve => setTimeout(resolve, SETTLED_MS))
    now = await openPages()
  }
}

// Takes over only with a whole build saved; until then the older worker stays.
// The first worker of all has nobody to wait for.
self.addEventListener('install', event => {
  event.waitUntil(save().then(() => self.registration.active && settled()).then(() => self.skipWaiting()))
})

// Caches from before v5 may hold API responses, so they go at once.
self.addEventListener('activate', event => {
  event.waitUntil(
    caches
      .keys()
      .then(keys => Promise.all(keys.filter(key => key !== CACHE_VERSION && key !== PREVIOUS_CACHE).map(key => caches.delete(key))))
      .then(() => self.clients.claim())
  )
})

// Each page says which build files it has loaded (plugins/pwa.client.ts).
self.addEventListener('message', event => {
  const { type, urls } = event.data ?? {}
  if (type !== 'cache-urls' || !Array.isArray(urls) || !locks) return
  const loaded = urls.map(url => new URL(url, self.location.origin).pathname).filter(path => BUILD_FILE.test(path))
  if (loaded.length) event.waitUntil(tidy(event.source.id, loaded))
})

self.addEventListener('fetch', event => {
  const { request } = event
  if (request.method !== 'GET') {
    return
  }

  const url = new URL(request.url)
  if (url.origin !== self.location.origin) {
    return
  }

  // Network only: never cache, never answer from a cache. A request that
  // carries a device or pairing secret is private whatever its path.
  if (MONITOR_API.test(url.pathname) || SECRET_HEADERS.some(name => request.headers?.has(name))) {
    return
  }

  if (request.mode === 'navigate') {
    const saving = save().catch(() => undefined)
    event.waitUntil(saving)
    event.respondWith(launch(request, saving))
    return
  }

  if (!isStaticAsset(url.pathname)) {
    return
  }

  event.respondWith(BUILD_FILE.test(url.pathname) && !url.search
    ? savedFile(request).then(saved => saved ?? fetch(request))
    : fetch(request).catch(async error => {
      const saved = await savedFile(request)
      if (!saved) throw error
      return saved
    }))
})
