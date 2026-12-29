import { expect, test, type Page } from './fixtures'
import { CORNER, PARENT_CONTROLS } from './helpers'

// What a device opens on, from every address and in every state. The one that
// matters most: a nursery ends on its light with its monitor starting, and
// nobody taps anything.

const KEY = 'riselight_riselight-monitor-credential-v1'
const NURSERY = { deviceId: 'pad', secret: 's'.repeat(43), role: 'monitor', monitorId: 'blue', householdId: 'home', displayName: 'Blue room' }
const PARENT = { ...NURSERY, deviceId: 'phone', role: 'owner', displayName: 'Phone' }
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1'
const settings = (monitorEnabled: boolean) => JSON.stringify({ version: 3, settings: { monitorEnabled, childLock: true } })
const AS_NURSERY = { [KEY]: JSON.stringify(NURSERY), 'nightlight-settings': settings(true), 'riselight-onboarded': '1', 'riselight-lock-default-v2': '1' }

/** Stored once, as it would be; what the page changes stays changed. */
const seed = (page: Page, items: Record<string, string>) => page.addInitScript(items => {
  if (sessionStorage.getItem('seeded')) return
  for (const [key, value] of Object.entries(items)) localStorage.setItem(key, value)
  sessionStorage.setItem('seeded', '1')
}, items)

/** Counts the nursery asking for its live room: its monitor is starting. */
const stub = async (page: Page) => {
  const api = { rooms: 0 }
  await page.context().route('**/media-token', route => {
    if (route.request().headers().authorization?.includes('pad')) api.rooms++
    return route.fulfill({ status: 503, json: { error: 'No media in this test' } })
  })
  for (const path of ['nurseries', 'family-devices', 'family-invites', 'nursery-claims**', 'connection-ticket', 'connection-check']) {
    await page.context().route(`**/${path}`, route => route.fulfill({ status: 503, json: { error: 'down' } }))
  }
  return api
}
const path = (page: Page) => new URL(page.url()).pathname
/** Opening the light's files takes real time, in which a paused clock would hold it back. */
const letTimePass = async (page: Page, ms: number) => {
  await page.clock.runFor(ms)
  await page.clock.resume()
}
const onLight = async (page: Page) => {
  await expect(page.locator(CORNER)).toBeAttached()
  expect(path(page)).toBe('/')
}
const runs = async (page: Page, api: { rooms: number }) => {
  const before = api.rooms
  await onLight(page)
  await expect.poll(() => api.rooms).toBeGreaterThan(before)
}

test.describe('a nursery', () => {
  test.use({ serviceWorkers: 'block', viewport: { width: 820, height: 1180 } })

  for (const address of ['/', '/monitor/', '/link/', '/start/', '/join/']) {
    test(`opened at ${address} ends on its light with its monitor starting, also after a reload`, async ({ page }) => {
      const api = await stub(page)
      await seed(page, AS_NURSERY)
      await page.goto(address)
      await expect.poll(() => api.rooms).toBeGreaterThan(0)
      await onLight(page)
      await page.reload()
      await runs(page, api)
    })
  }

  test('whose storage can’t be read at first shows its light, and starts its monitor once it can', async ({ page }) => {
    const api = await stub(page)
    await seed(page, AS_NURSERY)
    await page.addInitScript(() => {
      const read = Storage.prototype.getItem
      const locked = Date.now() + 4_000
      Storage.prototype.getItem = function (key) {
        if (key.includes('credential') && Date.now() < locked) throw new Error('locked')
        return read.call(this, key)
      }
    })
    await page.goto('/monitor/')
    await onLight(page)
    expect(api.rooms).toBe(0)
    await expect.poll(() => api.rooms, { timeout: 15_000 }).toBeGreaterThan(0)
  })

  test('that lost its settings but not its link starts its monitor, but not one switched off by hand', async ({ page }) => {
    const api = await stub(page)
    await seed(page, { [KEY]: JSON.stringify(NURSERY) })
    await page.goto('/')
    await runs(page, api)
    await page.evaluate(value => localStorage.setItem('nightlight-settings', value), settings(false))
    await page.goto('/manifest.webmanifest')
    await page.evaluate(value => localStorage.setItem('nightlight-settings', value), settings(false))
    const before = api.rooms
    await page.goto('/')
    await onLight(page)
    await page.waitForTimeout(2_000)
    expect(api.rooms).toBe(before)
  })

  test('that lost its link but not its settings stays on its light', async ({ page }) => {
    await stub(page)
    await seed(page, { 'nightlight-settings': settings(true), 'riselight-onboarded': '1' })
    await page.goto('/monitor/')
    await onLight(page)
  })
})

test('without any storage, the light comes on', async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(window, 'localStorage', { get: () => { throw new DOMException('denied', 'SecurityError') } }))
  await page.goto('/monitor/')
  await onLight(page)
})

test('a nursery that is offline opens on its light, from both addresses', async ({ page, context }) => {
  test.skip(test.info().project.name === 'webkit', 'Its service worker is off here: see playwright.config.ts')
  await stub(page)
  await seed(page, AS_NURSERY)
  await page.goto('/monitor/')
  await onLight(page)
  await page.waitForFunction(() => !!navigator.serviceWorker.controller)
  await expect.poll(() => page.evaluate(async () => {
    const files = performance.getEntriesByType('resource').map(entry => entry.name).filter(name => name.includes('/_nuxt/'))
    return files.length > 0 && (await Promise.all(files.map(file => caches.match(file)))).every(Boolean)
  }), { timeout: 15_000 }).toBe(true)
  await context.setOffline(true)
  for (const address of ['/', '/monitor/']) {
    await page.goto(address)
    await onLight(page)
  }
})

for (const address of ['/', '/monitor/']) {
  test(`an unknown device left alone at ${address} goes to the light after two minutes, for good`, async ({ page }) => {
    await page.clock.install()
    await page.goto(address)
    await expect(page.getByRole('heading', { name: address === '/' ? 'What is this device for?' : 'Link this phone' })).toBeVisible()
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 5_000))
    await page.clock.runFor(100_000)
    await expect(page.locator(CORNER)).toHaveCount(0)
    await letTimePass(page, 20_000)
    await onLight(page)
    // Locked, as if somebody had set it up and gone.
    await expect(page.locator(PARENT_CONTROLS)).toHaveCount(0)
    await page.reload()
    await onLight(page)
  })
}

test('a child tapping beside the question only puts the light off by two minutes', async ({ page }) => {
  await page.clock.install()
  await page.goto('/')
  await expect(page.getByTestId('start-question')).toBeVisible()
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 5_000))
  await page.clock.runFor(100_000)
  await page.mouse.click(5, 5)
  await page.clock.runFor(100_000)
  await expect(page.getByTestId('start-question')).toBeVisible()
  await letTimePass(page, 20_000)
  await onLight(page)
})

test('an iPad on which only “Watch a room” was tapped goes to the light too', async ({ page }) => {
  await page.clock.install()
  await page.goto('/')
  await page.getByRole('button', { name: 'Watch a room' }).click()
  await expect(page.getByRole('heading', { name: 'Link this phone' })).toBeVisible()
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 5_000))
  await letTimePass(page, 120_000)
  await onLight(page)
})

test('“Put it in a child’s room” opens the light with its first-run controls', async ({ page }) => {
  await page.goto('/')
  await page.getByRole('button', { name: 'Put it in a child’s room' }).click()
  await expect(page.locator(PARENT_CONTROLS)).toBeVisible()
  await page.reload()
  await onLight(page)
})

test.describe('a parent’s phone', () => {
  test.use({ serviceWorkers: 'block', viewport: { width: 390, height: 844 }, userAgent: IPHONE })

  test('opens on its rooms, and stays on the light through a reload once it was put there', async ({ page }) => {
    await stub(page)
    await seed(page, { ...AS_NURSERY, [KEY]: JSON.stringify(PARENT), 'nightlight-settings': settings(false) })
    await page.goto('/')
    await expect.poll(() => path(page)).toBe('/monitor/')
    await page.getByRole('button', { name: 'More' }).click()
    await page.getByRole('link', { name: 'Use as a night light' }).click()
    await onLight(page)
    await page.reload()
    await onLight(page)
    // A new visit, as from its icon.
    await page.evaluate(() => sessionStorage.removeItem('riselight-light-visit'))
    await page.goto('/')
    await expect.poll(() => path(page)).toBe('/monitor/')
  })

  test('without a link remembers “Watch a room”, and takes a typed code to the join screen', async ({ page }) => {
    await page.goto('/')
    await page.getByRole('button', { name: 'Watch a room' }).click()
    await expect(page.getByRole('heading', { name: 'Link this phone' })).toBeVisible()
    await page.goto('/')
    await expect(page.getByRole('heading', { name: 'Link this phone' })).toBeVisible()
    await page.getByLabel('Code from that phone').fill('123')
    await page.getByRole('button', { name: 'Continue' }).click()
    await expect(page.getByRole('alert')).toContainText('isn’t a RiseLight code')
    await page.getByLabel('Code from that phone').fill('rl 7k2m9 qxdpa')
    await page.getByRole('button', { name: 'Continue' }).click()
    await expect(page.getByRole('button', { name: 'Use a different code' })).toBeVisible()
  })

  test('from its Home Screen icon is told that the icon is linked on its own', async ({ page }) => {
    await page.addInitScript(() => Object.defineProperty(navigator, 'standalone', { value: true }))
    await page.goto('/')
    await page.getByRole('button', { name: 'Watch a room' }).click()
    await expect(page.getByRole('heading', { name: 'Link this icon once' })).toBeVisible()
    await page.getByLabel('Code from that phone').fill('RL-7K2M9-QXDPA')
    await page.getByRole('button', { name: 'Continue' }).click()
    await expect(page.getByRole('heading', { name: 'Add this phone' })).toBeVisible()
  })
})

test('a phone removed from its family is told so, and shown the way back', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 })
  await stub(page)
  await page.context().route('**/media-token', route => route.fulfill({ status: 401, json: { error: 'Device authorization failed' } }))
  await seed(page, { ...AS_NURSERY, [KEY]: JSON.stringify(PARENT) })
  await page.goto('/monitor/')
  await expect(page.getByRole('alert').filter({ hasText: 'This phone was signed out' })).toBeVisible()
  await page.getByRole('button', { name: 'None of my phones work' }).click()
  await page.getByRole('button', { name: 'Back' }).click()
  expect(await page.evaluate(key => localStorage.getItem(key), KEY)).not.toBeNull()
  await page.getByRole('button', { name: 'Link this phone again' }).click()
  await expect(page.getByRole('heading', { name: 'Link this phone' })).toBeVisible()
  expect(await page.evaluate(key => localStorage.getItem(key), KEY)).toBeNull()
})

test('an iPad linked as a parent’s keeps opening on the light until “Open on my rooms” is on', async ({ page }) => {
  await page.setViewportSize({ width: 820, height: 1180 })
  await stub(page)
  await seed(page, { ...AS_NURSERY, [KEY]: JSON.stringify(PARENT), 'nightlight-settings': JSON.stringify({ version: 3, settings: { childLock: false } }) })
  await page.goto('/')
  await onLight(page)
  await page.mouse.click(410, 590)
  await page.getByRole('button', { name: 'Settings' }).click()
  await page.locator('[data-section="devices"]').click()
  await page.getByRole('switch', { name: 'Open on my rooms' }).click()
  await page.goto('/')
  await expect.poll(() => path(page)).toBe('/monitor/')
})

test('the question and the link screen fit small screens and larger text', async ({ page }) => {
  for (const viewport of [{ width: 320, height: 568 }, { width: 568, height: 320 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(viewport)
    for (const address of ['/start/', '/link/']) {
      await page.goto('/')
      await expect(page.getByTestId('start-question')).toBeVisible()
      if (address === '/link/') {
        await page.getByRole('button', { name: 'Watch a room' }).click()
        await expect(page.getByTestId('link-phone')).toBeVisible()
      }
      await page.evaluate(() => { document.documentElement.style.fontSize = '150%' })
      for (const control of await page.locator('.join-card button, .join-card a').all()) {
        await control.scrollIntoViewIfNeeded()
        await expect(control).toBeInViewport({ ratio: 1 })
      }
      expect(await page.evaluate(() => document.querySelector('.join-page')!.scrollWidth <= innerWidth)).toBe(true)
    }
  }
})
