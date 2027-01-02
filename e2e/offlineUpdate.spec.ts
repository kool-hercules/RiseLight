import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import type { ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test as base, type Page } from './fixtures'
import { CORNER, seedReturningParent } from './helpers'
import { silence } from './silence'
import { deploy, KILL_FILE, removeDeploys, Site, type Deploy } from './offline/site'

// A nursery page through deploys, with the Wi-Fi gone at each stage: after any
// reload it is one whole build with its light and its bunny, the older or the
// newer one. Against real builds: OFFLINE_DEPLOYS=<folder> with main1, main2,
// same1 (main1's code, this worker), new1, new2 (new1's worker) and new3
// (another worker).

let main1: Deploy, main2: Deploy, same1: Deploy, new1: Deploy, new2: Deploy, new3: Deploy
base.beforeAll(() => {
  main1 = deploy('main1', { before: true })
  main2 = deploy('main2', { before: true })
  same1 = deploy('same1', { like: 'main1' })
  new1 = deploy('new1')
  new2 = deploy('new2')
  new3 = deploy('new3', { worker: true })
})
base.afterAll(removeDeploys)

const test = base.extend<{ site: Site }>({
  // Storage on disk, as on an iPad: WebKit's private tabs keep theirs in memory, which goes wrong in other ways.
  context: async ({ playwright, browserName, launchOptions, viewport }, use) => {
    const folder = mkdtempSync(join(tmpdir(), 'riselight-browser-'))
    const context = await playwright[browserName].launchPersistentContext(folder, { ...launchOptions, viewport, serviceWorkers: 'allow' })
    await use(context)
    await context.close()
    rmSync(folder, { recursive: true, force: true })
  },
  // eslint-disable-next-line no-empty-pattern
  site: async ({}, use) => {
    const site = await new Site(new1).open()
    await use(site)
    site.close()
  }
})
// Many reloads and launches that wait out their limit.
test.describe.configure({ timeout: 90_000 })

/** The page shows its light and its whole picture, and everything it runs is of this one build. */
const shows = async (page: Page, { id, files }: Deploy) => {
  await expect(page.locator(CORNER)).toBeVisible()
  expect(await page.content()).toContain(id)
  // The picture itself waits up to 4 s for a worker in control (components/KidScene.vue).
  await expect.poll(() => page.locator('.kid-scene img').evaluateAll(images =>
    images.length > 0 && images.every(image => (image as HTMLImageElement).complete && (image as HTMLImageElement).naturalWidth > 0)), { timeout: 15_000 }).toBe(true)
  const loaded = await page.evaluate(() => performance.getEntriesByType('resource').map(entry => new URL(entry.name).pathname).filter(path => path.startsWith('/_nuxt/')))
  expect(loaded.length).toBeGreaterThan(5)
  expect(loaded.filter(path => !files.includes(path))).toEqual([])
}

/** Every path in every cache, but for the notes about open pages. */
const saved = (page: Page) => page.evaluate(async () => {
  const paths: string[] = []
  for (const name of await caches.keys()) {
    for (const request of await (await caches.open(name)).keys()) paths.push(`${name} ${request.url.slice(location.origin.length)}`)
  }
  return paths.filter(path => !path.includes(' /open-page?')).sort()
})
const savedWhole = (page: Page, { id }: Deploy) => page.evaluate(async id =>
  (await (await (await caches.open('riselight-v6')).match('/'))?.text())?.includes(id) ?? false, id)
/**
 * Nothing but this build is kept, if need be after another load or two: on a slow machine a page has had its last say
 * before the new worker takes over, and Chromium can put that off until the next load.
 */
const keepsOnly = async (page: Page, { id, files }: Deploy) => {
  const icons = ['/', '/apple-touch-icon.png', '/favicon.ico', '/icon.svg', '/icons/icon-192.png', '/icons/icon-512.png', '/manifest.webmanifest']
  const all = [...icons, `/offline-files.json?${id}`, ...files.filter(path => !path.endsWith('latest.json'))]
  const only = all.map(path => `riselight-v6 ${path}`).sort()
  await expect(async () => {
    try {
      await expect.poll(() => saved(page), { timeout: 12_000 }).toEqual(only)
    } catch (error) {
      await page.reload()
      throw error
    }
  }).toPass({ timeout: 45_000 })
}

const open = async (page: Page, site: Site) => {
  await page.goto(site.url)
  await shows(page, site.now)
  await page.waitForFunction(() => !!navigator.serviceWorker.controller)
}
/** A nursery page on a build of the worker before, which has kept its files. */
const openBefore = async (page: Page, site: Site) => {
  site.now = main1
  await seedReturningParent(page)
  await open(page, site)
  await page.reload()
  await shows(page, main1)
  await expect.poll(async () => (await saved(page)).filter(path => path.includes('/_nuxt/')).length).toBeGreaterThan(20)
}
const openNew = async (page: Page, site: Site) => {
  await seedReturningParent(page)
  await open(page, site)
  await keepsOnly(page, new1)
}
/** What the browser does by itself some time after a deploy. */
const lookForWorker = (page: Page) => page.evaluate(async () => { await (await navigator.serviceWorker.getRegistration())!.update().catch(() => undefined) })
/** The page is still the one that was marked: nothing reloaded it. */
const mark = (page: Page) => page.evaluate(() => {
  const own = window as never as { marked: boolean; tookOver?: boolean }
  own.marked = true
  own.tookOver = false
  navigator.serviceWorker.addEventListener('controllerchange', () => { own.tookOver = true })
})
const isMarked = (page: Page) => page.evaluate(() => (window as never as { marked?: boolean }).marked === true)
/** Another worker answers for the marked page now. A reload in that very instant can go unanswered in Chromium, whichever worker it is. */
const tookOver = (page: Page) => expect.poll(() => page.evaluate(() => (window as never as { tookOver?: boolean }).tookOver === true), { timeout: 15_000 }).toBe(true)

const stall = (path: string) => path.startsWith('/_nuxt/')
/** Any one of these builds, whole. */
const showsOneOf = async (page: Page, ...builds: Deploy[]) => {
  await expect(page.locator(CORNER)).toBeVisible()
  const content = await page.content()
  await shows(page, builds.find(({ id }) => content.includes(id))!)
}

test.describe('from the worker before this one', () => {
  test('an update behind the open page: offline is the old build until the new one is saved whole', async ({ page, site }) => {
    await openBefore(page, site)
    await mark(page)
    site.now = new1
    site.trouble = stall
    await lookForWorker(page)
    await tookOver(page)
    await shows(page, main1)
    expect(await isMarked(page)).toBe(true)
    site.wifi(false)
    await page.reload()
    await shows(page, main1)

    site.trouble = null
    site.wifi(true)
    await page.reload()
    await shows(page, new1)
    await keepsOnly(page, new1)
    site.wifi(false)
    await page.reload()
    await shows(page, new1)
  })

  test('an update behind the open page keeps its files, and is there offline once saved', async ({ page, site }) => {
    await openBefore(page, site)
    await mark(page)
    site.now = new1
    await lookForWorker(page)
    await tookOver(page)
    await expect.poll(() => savedWhole(page, new1), { timeout: 15_000 }).toBe(true)
    await shows(page, main1)
    expect(await isMarked(page)).toBe(true)
    // It runs a build this worker has not saved, so its files stay.
    expect((await saved(page)).filter(path => path.startsWith('riselight-v5 /_nuxt/')).length).toBeGreaterThan(20)

    site.wifi(false)
    await page.reload()
    await shows(page, new1)
    site.wifi(true)
    await page.reload()
    await keepsOnly(page, new1)
  })

  test('a private tab keeps its page too, while nothing new is saved', async ({ browser, site }) => {
    const context = await browser.newContext({ serviceWorkers: 'allow' })
    const page = await context.newPage()
    await silence(page)
    await openBefore(page, site)
    // A page that has looked into the storage itself would keep it there.
    await page.reload()
    await shows(page, main1)
    await mark(page)
    site.now = new1
    site.trouble = path => path === '/offline-files.json'
    await lookForWorker(page)
    await tookOver(page)
    // The worker before has to be gone.
    await page.waitForTimeout(1_500)
    site.wifi(false)
    await page.reload()
    await shows(page, main1)
    await context.close()
  })

  test('a page that lost its scripts offline comes back with one reload online', async ({ page, site }) => {
    await openBefore(page, site)
    site.now = new1
    // The Wi-Fi goes as soon as the new start page is there.
    site.trouble = (path, response) => {
      if (path === '/') response.on('finish', () => site.wifi(false))
      return false
    }
    await page.reload({ waitUntil: 'commit' })
    await expect(page.locator('#__nuxt')).toBeEmpty()
    site.trouble = null
    site.wifi(true)
    await page.reload()
    await shows(page, new1)
  })

  test('one reload online is enough, and the old files go', async ({ page, site }) => {
    await openBefore(page, site)
    site.now = new1
    await page.reload()
    await shows(page, new1)
    await keepsOnly(page, new1)
    site.wifi(false)
    await page.reload()
    await shows(page, new1)
  })

  test('a deploy that changes no build file leaves no moment without a whole page', async ({ page, site }) => {
    await openBefore(page, site)
    site.now = same1
    // The Wi-Fi goes as soon as the new start page is there.
    site.trouble = (path, response) => {
      if (path === '/') response.on('finish', () => site.wifi(false))
      return false
    }
    await page.reload()
    await shows(page, same1)
    await page.reload()
    await shows(page, same1)
    site.trouble = null
    site.wifi(true)
    await page.reload()
    await shows(page, same1)
    await keepsOnly(page, same1)
  })

  test('an iPad whose saved page lost its files opens again', async ({ page, site }) => {
    await openBefore(page, site)
    await mark(page)
    site.now = main2
    await lookForWorker(page)
    await tookOver(page)
    await expect.poll(() => page.evaluate(async id => (await (await caches.match('/'))!.text()).includes(id), main2.id)).toBe(true)
    site.wifi(false)
    await page.reload()
    await expect(page.locator('#__nuxt')).toBeEmpty()

    site.wifi(true)
    site.now = new1
    await page.reload()
    await shows(page, new1)
    await keepsOnly(page, new1)
    site.wifi(false)
    await page.reload()
    await shows(page, new1)
  })

  test('an iPad that cannot save opens the newest page online, though the saved one lost its files', async ({ page, site }) => {
    await openBefore(page, site)
    await mark(page)
    site.now = main2
    await lookForWorker(page)
    await tookOver(page)
    await expect.poll(() => page.evaluate(async id => (await (await caches.match('/'))!.text()).includes(id), main2.id)).toBe(true)
    await mark(page)
    site.now = new1
    site.trouble = (path, response) => {
      if (path !== '/offline-files.json') return false
      response.writeHead(404, { 'content-type': 'text/plain' }).end('gone')
      return true
    }
    await lookForWorker(page)
    await tookOver(page)
    // And a newer deploy: main2's files are gone from the site.
    for (const next of [new1, new2]) {
      site.now = next
      await page.reload()
      await shows(page, next)
    }
    expect((await saved(page)).filter(path => path.startsWith('riselight-v6'))).toEqual([])
    site.trouble = null
    await page.reload()
    await shows(page, new2)
    await keepsOnly(page, new2)
    site.wifi(false)
    await page.reload()
    await shows(page, new2)
  })
})

for (const [what, next] of [['the same worker', () => new2], ['another worker', () => new3]] as const) {
  test.describe(`a deploy with ${what}`, () => {
    test('offline before any reload is the old build; one reload online is the new one, also offline', async ({ page, site }) => {
      await openNew(page, site)
      site.now = next()
      site.wifi(false)
      await page.reload()
      await shows(page, new1)
      site.wifi(true)
      await page.reload()
      await shows(page, next())
      site.wifi(false)
      await page.reload()
      await shows(page, next())
      // Old files go only after a look at the newest build, so online.
      site.wifi(true)
      await keepsOnly(page, next())
    })

    test('a worker that looks behind the open page leaves it alone', async ({ page, site }) => {
      await openNew(page, site)
      await mark(page)
      site.now = next()
      await lookForWorker(page)
      if (next() === new3) await tookOver(page)
      await shows(page, new1)
      expect(await isMarked(page)).toBe(true)
      if (next() === new3) await expect.poll(() => savedWhole(page, new3), { timeout: 15_000 }).toBe(true)
      site.wifi(false)
      await page.reload()
      await shows(page, next() === new3 ? new3 : new1)
    })

    test('Wi-Fi that stalls and drops while it saves leaves the old build', async ({ page, site }) => {
      await openNew(page, site)
      site.now = next()
      // The first files arrive, the rest never do.
      let sent = 0
      site.trouble = path => path.startsWith('/_nuxt/') && ++sent > 5
      // Not its load event: WebKit's six connections all wait here, and the manifest's request behind them.
      await page.reload({ waitUntil: 'commit' })
      await shows(page, new1)
      expect(sent).toBeGreaterThan(5)
      site.wifi(false)
      await page.reload()
      await shows(page, new1)
      site.trouble = null
      site.wifi(true)
      await page.reload()
      await shows(page, next())
      await keepsOnly(page, next())
    })
  })
}

// Some seconds after its load a page says once more which files it has. The
// worker before this one fetched them again then, from whichever deploy was live.
for (const seconds of [1, 4, 7]) {
  test(`a deploy ${seconds} s after a load leaves a whole build saved`, async ({ page, site }) => {
    await openNew(page, site)
    await page.reload()
    await page.waitForTimeout(seconds * 1_000)
    site.now = new2
    await page.waitForTimeout((9 - seconds) * 1_000)
    site.wifi(false)
    await page.reload()
    await showsOneOf(page, new1, new2)
  })
}

const failures: Record<string, (response: ServerResponse) => void> = {
  'a 404': response => response.writeHead(404, { 'content-type': 'text/plain' }).end('gone'),
  'the start page in its place': response => response.writeHead(200, { 'content-type': 'text/html; charset=UTF-8' }).end('<!DOCTYPE html><title>RiseLight</title>'),
  'half a file': response => {
    response.writeHead(200, { 'content-type': 'application/javascript', 'content-length': '5000' }).write('export const half = 1;')
    setTimeout(() => response.destroy(), 100)
  }
}
for (const [what, answer] of Object.entries(failures)) {
  test(`${what} for one file leaves the old build, and the next launch gets the new one`, async ({ page, site }) => {
    await openNew(page, site)
    site.now = new3
    const lost = new3.files.find(path => path.endsWith('.js') && !new1.files.includes(path))!
    site.trouble = (path, response) => {
      if (path !== lost) return false
      answer(response)
      return true
    }
    await page.reload()
    await shows(page, new1)
    expect(site.asked).toContain(lost)
    site.wifi(false)
    await page.reload()
    await shows(page, new1)
    site.trouble = null
    site.wifi(true)
    await page.reload()
    await shows(page, new3)
    await keepsOnly(page, new3)
  })
}

test('a full iPad keeps the old build', async ({ page, site, browserName }) => {
  test.skip(browserName !== 'chromium', 'Only Chromium can be given less room.')
  await openNew(page, site)
  const devtools = await page.context().newCDPSession(page)
  const { usage } = await devtools.send('Storage.getUsageAndQuota', { origin: new URL(site.url).origin })
  await devtools.send('Storage.overrideQuotaForOrigin', { origin: new URL(site.url).origin, quotaSize: usage + 100_000 })
  site.now = new2
  await page.reload()
  await shows(page, new1)
  site.wifi(false)
  await page.reload()
  await shows(page, new1)
  site.wifi(true)
  // A corrected worker needs no room.
  await mark(page)
  site.now = new3
  await lookForWorker(page)
  await tookOver(page)
  await page.reload()
  await shows(page, new1)
  site.now = new2
  await devtools.send('Storage.overrideQuotaForOrigin', { origin: new URL(site.url).origin })
  await page.reload()
  await shows(page, new2)
})

test('an open page finds its files through two more deploys, and they go when it closes', async ({ page, site }) => {
  await openNew(page, site)
  const second = await page.context().newPage()
  await silence(second)
  await seedReturningParent(second)
  for (const next of [new2, new3]) {
    site.now = next
    await second.goto(site.url)
    await shows(second, next)
    await expect.poll(() => savedWhole(second, next)).toBe(true)
  }
  // Long enough for the last worker to take over and for both pages to have said what they use.
  await second.waitForTimeout(6_000)
  // Every file of the first build, as the page would load it later, with the Wi-Fi gone.
  site.wifi(false)
  const lost = await page.evaluate(async files => {
    const missing: string[] = []
    for (const file of files) {
      const response = await fetch(file)
      if (!response.ok || response.headers.get('content-type')?.includes('text/html')) missing.push(file)
    }
    return missing
  }, new1.files.filter(path => !path.endsWith('latest.json')))
  expect(lost).toEqual([])
  site.wifi(true)

  await page.close()
  await second.reload()
  await shows(second, new3)
  await keepsOnly(second, new3)
})

// The start page's Clear-Site-Data is for the browser's own cache alone. The
// link to the family, the settings and the sign-in are all in localStorage.
for (const where of ['on disk', 'in a private tab']) {
  test(`emptying the browser's cache leaves the link, the settings, the sign-in and the saved build, ${where}`, async ({ page: onDisk, browser, site }) => {
    const other = where === 'on disk' ? null : await browser.newContext({ serviceWorkers: 'allow' })
    const page = other ? await other.newPage() : onDisk
    if (other) await silence(page)
    await page.goto(site.url)
    // Once, by hand: seedReturningParent would write these again at every launch.
    await page.evaluate(() => {
      localStorage.setItem('riselight-onboarded', '1')
      localStorage.setItem('riselight-lock-default-v2', '1')
      localStorage.setItem('nightlight-settings', JSON.stringify({ version: 2, settings: { ambientSound: 'off', ambientAutoStart: false } }))
    })
    await page.reload()
    await open(page, site)
    await keepsOnly(page, new1)
    const before = await page.evaluate(async () => {
      localStorage.setItem('kept', 'local')
      sessionStorage.setItem('kept', 'session')
      document.cookie = 'kept=cookie; max-age=86400'
      await new Promise<void>((done, failed) => {
        const open = indexedDB.open('kept', 1)
        open.onupgradeneeded = () => { open.result.createObjectStore('kept').put('database', 'kept') }
        open.onsuccess = () => { open.result.close(); done() }
        open.onerror = () => failed(open.error)
      })
      return Object.entries(localStorage).sort()
    })
    const savedBefore = await saved(page)
    expect((await page.request.get(site.url)).headers()['clear-site-data']).toBe('"cache"')
    for (let launch = 0; launch < 3; launch++) {
      // Asked for afresh each time, so the whole answer comes, with its headers.
      await page.goto(`${site.url}?launch=${launch}`)
      await shows(page, new1)
    }
    expect(await page.evaluate(() => Object.entries(localStorage).sort())).toEqual(before)
    expect(await page.evaluate(async () => ({
      session: sessionStorage.getItem('kept'),
      cookie: document.cookie,
      database: await new Promise(done => {
        const open = indexedDB.open('kept', 1)
        open.onsuccess = () => { open.result.transaction('kept').objectStore('kept').get('kept').onsuccess = event => done((event.target as IDBRequest).result) }
      }),
      worker: !!navigator.serviceWorker.controller
    }))).toEqual({ session: 'session', cookie: 'kept=cookie', database: 'database', worker: true })
    expect(await saved(page)).toEqual(savedBefore)
    site.wifi(false)
    await page.reload()
    await shows(page, new1)
    await other?.close()
  })
}

// What a worker must never do is keep the next one out.
const hasWorker = (page: Page) => page.evaluate(async () => !!(await navigator.serviceWorker.getRegistration()))
test('the emergency worker takes a device off this one, and the next good worker is back at once', async ({ page, site }) => {
  await openNew(page, site)
  site.worker = KILL_FILE
  await page.reload()
  await shows(page, new1)
  await expect.poll(() => hasWorker(page), { timeout: 15_000 }).toBe(false)
  site.asked = []
  await page.reload()
  await shows(page, new1)
  expect(site.asked.filter(path => path.startsWith('/_nuxt/')).length).toBeGreaterThan(5)

  site.worker = null
  site.now = new2
  await page.reload()
  await shows(page, new2)
  await keepsOnly(page, new2)
  site.wifi(false)
  await page.reload()
  await shows(page, new2)
})

test.describe('after a download that never ends, with the page left open', () => {
  test.skip(({ browserName }) => browserName === 'chromium', 'The debugger that Playwright attaches to a worker makes Chromium keep it.')
  const corrected = `${readFileSync('public/sw.js', 'utf8')}\n// corrected\n`
  for (const [what, worker] of [['a corrected worker', corrected], ['the emergency worker', KILL_FILE]] as const) {
    test(`${what} gets in`, async ({ page, site }) => {
      await openNew(page, site)
      site.now = new2
      site.trouble = path => path !== '/sw.js' && path !== '/'
      await page.reload({ waitUntil: 'commit' })
      await shows(page, new1)
      site.trouble = null
      site.worker = worker
      await mark(page)
      await lookForWorker(page)
      if (worker === corrected) await expect.poll(() => page.evaluate(() => (window as never as { tookOver?: boolean }).tookOver === true), { timeout: 45_000 }).toBe(true)
      else await expect.poll(() => hasWorker(page), { timeout: 45_000 }).toBe(false)
      expect(await isMarked(page)).toBe(true)
      await page.reload()
      await shows(page, new2)
    })
  }
})
