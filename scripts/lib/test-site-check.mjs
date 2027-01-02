// Looks at a deploy of the test copy the way its visitors would (docs/test-site.md).
// It only reads: nothing is saved there but when a made-up device was last seen.
import { existsSync, readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from '@playwright/test'
import { TEST_SERVICE } from './settings-guard.mjs'
import { devicesFor } from './test-families.mjs'

const PAGES = ['/', '/monitor/', '/join/', '/link/', '/start/', '/sign-in/', '/privacy/']
const CREDENTIAL = 'riselight_riselight-monitor-credential-v1'
const PATIENCE_MS = 20_000
/** Long enough for an online page to have its build saved for later. */
const SAVING_MS = 12_000

const wait = ms => new Promise(done => { setTimeout(done, ms) })
const until = async (what, test, ms = PATIENCE_MS) => {
  const end = Date.now() + ms
  for (;;) {
    if (await Promise.resolve().then(test).catch(() => false)) return
    if (Date.now() > end) throw new Error(what)
    await wait(250)
  }
}
const same = (one, other) => JSON.stringify(one) === JSON.stringify(other)

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.webp': 'image/webp', '.png': 'image/png', '.webmanifest': 'application/manifest+json' }

/** A built site: in a folder, or at an address. Like Netlify, a missing file is answered with the start page. */
const buildAt = where => {
  if (/^https?:/.test(where)) {
    return async path => {
      const response = await fetch(where + path, { redirect: 'manual', signal: AbortSignal.timeout(PATIENCE_MS) })
      const headers = Object.fromEntries(['content-type', 'content-security-policy', 'location'].flatMap(name => response.headers.has(name) ? [[name, response.headers.get(name)]] : []))
      return { status: response.status, headers, body: Buffer.from(await response.arrayBuffer()) }
    }
  }
  const root = resolve(where)
  if (!existsSync(join(root, 'index.html'))) throw new Error(`There is no built site in ${where}`)
  return async path => {
    const pathname = decodeURIComponent(new URL(path, 'http://x').pathname)
    for (const name of [pathname, `${pathname}/index.html`, '/index.html']) {
      const file = resolve(root, `.${name}`)
      const body = file.startsWith(root + sep) ? await readFile(file).catch(() => null) : null
      if (body) return { status: 200, headers: { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' }, body }
    }
    return { status: 404, headers: {}, body: '' }
  }
}

/** Every path that is a function and not a page: never passed on, as the older build may be the live site's. */
const FUNCTIONS = [...readFileSync(fileURLToPath(new URL('../../netlify.toml', import.meta.url)), 'utf8').matchAll(/^\s*from = "(\/[\w-]+)/gm)].map(([, path]) => path)
const isFunction = path => [...FUNCTIONS, '/.netlify'].some(start => path === start || path.startsWith(`${start}/`) || path.startsWith(`${start}?`))

/** One address on this computer where one build takes the place of another, and the internet can go away. */
const deploying = async first => {
  const site = { now: first, online: true }
  const server = createServer(async (request, answer) => {
    if (!site.online) return request.socket.destroy()
    if (request.method !== 'GET' || isFunction(request.url)) return answer.writeHead(503, { 'content-type': 'application/json' }).end('{}')
    try {
      const { status, headers, body } = await site.now(request.url)
      answer.writeHead(status, { ...headers, 'cache-control': 'no-cache' }).end(body)
    } catch {
      request.socket.destroy()
    }
  })
  await new Promise(done => { server.listen(0, '127.0.0.1', done) })
  return Object.assign(site, {
    url: `http://127.0.0.1:${server.address().port}/`,
    close: () => { server.closeAllConnections(); server.close() }
  })
}

/** A device that has been used before, and a clock at 11 in the evening. */
const asNightLight = async context => {
  await context.addInitScript(() => {
    localStorage.setItem('riselight-onboarded', '1')
    localStorage.setItem('riselight-lock-default-v2', '1')
  })
  const page = await context.newPage()
  await page.clock.install({ time: new Date(new Date().setHours(23, 0, 0, 0)) })
  return page
}

/** The night's picture is on the screen, whole. */
const isLit = page => page.locator('[data-scene="night"].kid-scene__layer--active').evaluate(layer => {
  const art = layer.closest('.kid-scene__art')
  const images = [...layer.querySelectorAll('img')]
  return getComputedStyle(layer.closest('.kid-scene')).visibility === 'visible' && Number(getComputedStyle(art).opacity) > 0 &&
    images.length > 0 && images.every(image => image.complete && image.naturalWidth > 0)
}, undefined, { timeout: 2_000 })

const buildOf = page => page.evaluate(() => window.__NUXT__?.config?.app?.buildId ?? null)

/** What a made-up device is told: the status, and the names of its rooms. */
const roomsFor = async (address, credential) => {
  const response = await fetch(`${address}/nurseries`, {
    headers: { authorization: `Device ${credential.deviceId}.${credential.secret}` }, redirect: 'error', signal: AbortSignal.timeout(PATIENCE_MS)
  })
  const list = await response.json().catch(() => null)
  return { status: response.status, rooms: list?.nurseries?.map(({ displayName }) => displayName) ?? null }
}

/**
 * What a built page could reach besides its own site and the test copy's service: the
 * address its API calls go to, and everything its security policy lets it connect to.
 * `live`: the address of the live site, if it is known.
 */
export const reachesElsewhere = (html, policy, address, live = null) => {
  const reached = [...html.matchAll(/monitorApiBase:\s*"([^"]*)"/g)].map(([, base]) => JSON.parse(`"${base}"`))
  if (!reached.length) return ['an API address that can\'t be read']
  const own = new URL(address).host
  const connect = /connect-src ([^;]*)/.exec(policy)?.[1].split(/\s+/) ?? []
  const hosts = [...reached.filter(Boolean), ...connect.filter(source => source && source !== "'self'")]
    .map(source => source.replace(/^\w+:\/\//, '').replace(/\/.*$/, ''))
    // LiveKit Cloud is in every build's policy, and no test copy has an address or a key for it.
    .filter(host => host !== own && host !== '*.livekit.cloud' && !host.endsWith('.invalid') && !host.startsWith(`${TEST_SERVICE}.`) && !/^(localhost|127\.0\.0\.1)(:|$)/.test(host))
  if (live && (html + policy).includes(new URL(live).host)) hosts.push(new URL(live).host)
  return [...new Set(hosts)]
}

const seed = (context, credential) => context.addInitScript(([key, value]) => localStorage.setItem(key, value), [CREDENTIAL, JSON.stringify(credential)])

/** Goes through everything and says what it found. True if all of it is right. */
export const checkSite = async ({ address, old, key, say = console.log }) => {
  const devices = devicesFor(key)
  let right = true
  const step = async (name, work) => {
    try {
      await work()
      say(`ok      ${name}`)
      return true
    } catch (error) {
      right = false
      // The first line only: Playwright's own go on about what was on the page.
      say(`FAILED  ${name}: ${String(error?.message ?? error).split('\n')[0]}`)
      return false
    }
  }

  // First, as it also shows that this is the test copy: nobody else knows these devices.
  const known = await step('made-up devices get their own rooms, and no others', async () => {
    for (const [name, { credential, rooms }] of Object.entries(devices)) {
      const got = await roomsFor(address, credential)
      if (got.status !== 200) throw new Error(`"${name}" was answered ${got.status}${got.status === 503 ? ' (the function log on Netlify says why)' : ''}`)
      if (!same(got.rooms, rooms)) throw new Error(`"${name}" got other rooms than its own`)
    }
  })
  if (!known) {
    say('Stopped: this is not the test copy, or it can\'t reach its database. Nothing else was tried.')
    return false
  }
  await step('a stranger gets none', async () => {
    const { status } = await roomsFor(address, { ...devices.owner.credential, secret: 'x'.repeat(43) })
    if (status !== 401) throw new Error(`answered ${status}`)
  })

  await step('no page names the live site, or any other', async () => {
    for (const path of PAGES) {
      const response = await fetch(address + path, { signal: AbortSignal.timeout(PATIENCE_MS) })
      const elsewhere = reachesElsewhere(await response.text(), response.headers.get('content-security-policy') ?? '', address, /^https?:/.test(old) ? old : null)
      if (elsewhere.length) throw new Error(`${path} names ${elsewhere.join(', ')}. Build it again with "npm run test-site -- build"`)
    }
  })

  const browser = await chromium.launch({ args: ['--mute-audio'] })
  try {
    await step(`${PAGES.length} pages open`, async () => {
      for (const path of PAGES) {
        const context = await browser.newContext({ serviceWorkers: 'block' })
        const page = await context.newPage()
        const errors = []
        page.on('pageerror', error => errors.push(error.message))
        page.on('console', message => { if (/Content Security Policy/i.test(message.text())) errors.push('the security policy blocked something') })
        const response = await page.goto(address + path, { timeout: PATIENCE_MS })
        if (response?.status() !== 200) throw new Error(`${path} answered ${response?.status()}`)
        if (!response.headers()['content-security-policy']) throw new Error(`${path} has no security policy`)
        await until(`${path} stayed empty`, () => page.evaluate(() => (document.querySelector('#__nuxt')?.textContent ?? '').trim().length > 0))
        if (errors.length) throw new Error(`${path}: ${errors[0]}`)
        await context.close()
      }
    })

    await step('a parent\'s phone shows its rooms', async () => {
      const context = await browser.newContext({ serviceWorkers: 'block' })
      await seed(context, devices.owner.credential)
      const page = await context.newPage()
      await page.goto(`${address}/monitor/`, { timeout: PATIENCE_MS })
      for (const room of devices.owner.rooms) {
        await until(`"${room}" is not on the page`, () => page.evaluate(name => document.body.innerText.includes(name), room))
      }
      await context.close()
    })

    await step('the night light lights', async () => {
      const context = await browser.newContext({ serviceWorkers: 'block' })
      const page = await asNightLight(context)
      await page.goto(address, { timeout: PATIENCE_MS })
      await until('no light', () => isLit(page))
      await context.close()
    })

    await step('an older page survives the update, offline too', async () => {
      const site = await deploying(buildAt(old))
      const context = await browser.newContext()
      try {
        const page = await asNightLight(context)
        await page.goto(site.url)
        await until('the older build gives no light', () => isLit(page))
        await until('the older build has no offline worker', () => page.evaluate(() => !!navigator.serviceWorker.controller))
        await page.reload()
        await until('the older build gives no light', () => isLit(page))
        const before = await buildOf(page)
        await wait(SAVING_MS)

        // The new build is there, and the internet goes away before the page has seen it.
        site.now = buildAt(address)
        site.online = false
        await page.reload()
        await until('no light after going offline on the older build', () => isLit(page))

        // Back online the page finds the new build, and then has to do without the internet again.
        site.online = true
        await page.reload()
        await until('no light after the update', () => isLit(page))
        await wait(SAVING_MS)
        await page.reload()
        await until('no light on the new build', () => isLit(page))
        const after = await buildOf(page)
        if (!after || after === before) throw new Error('the page never got the new build. Is --old the same one?')
        await wait(SAVING_MS)
        site.online = false
        await page.reload()
        await until('no light after going offline on the new build', () => isLit(page))
        if (await buildOf(page) !== after) throw new Error('offline it went back to the older build')
      } finally {
        await context.close()
        site.close()
      }
    })
  } finally {
    await browser.close()
  }
  say(right ? 'All right.' : 'Not all right.')
  return right
}

const openWindow = async (address, credential) => {
  const browser = await chromium.launch({ headless: false, args: ['--mute-audio'] })
  const context = await browser.newContext({ viewport: null })
  if (credential) await seed(context, credential)
  const page = await context.newPage()
  await page.goto(address)
  await page.waitForEvent('close', { timeout: 0 })
  await browser.close()
}

/** A window as one of the made-up devices, until it is closed. */
export const openAs = async (address, credential) => {
  if ((await roomsFor(address, credential)).status !== 200) {
    console.error('This address doesn\'t know that device. Nothing was opened.')
    process.exitCode = 1
    return
  }
  await openWindow(`${address}${credential.role === 'monitor' ? '/' : '/monitor/'}`, credential)
}

/** A window as somebody new who was sent the made-up invitation. */
export const openInvitation = (address, token) => openWindow(`${address}/join/#i=${token}`)
