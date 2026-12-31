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
/** The server refuses this phone, whatever it asks. */
const signedOut = async (page: Page) => {
  for (const path of ['media-token', 'nurseries']) await page.context().route(`**/${path}`, route => route.fulfill({ status: 401, json: { error: 'Device authorization failed' } }))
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

  // In the app the credential comes from the keychain, which answers although the page's storage doesn't.
  for (const [what, answers] of [['all of its storage', null], ['its storage, but for the credential,', 'credential'], ['its credential', 'other']] as const) {
    for (const on of [true, false]) {
      test(`with ${on ? 'its monitor on' : 'its monitor switched off by hand'}, opened while ${what} can’t be read, ${on ? 'starts by itself' : 'stays off'} once it can`, async ({ page }) => {
        const api = await stub(page)
        const own = { monitorEnabled: on, childLock: true, schedule: Array.from({ length: 7 }, () => ({ okayTime: '06:15', bedtime: '20:05' })) }
        await seed(page, { ...AS_NURSERY, 'nightlight-settings': JSON.stringify({ version: 3, settings: own }) })
        await page.addInitScript(answers => {
          const read = Storage.prototype.getItem
          const locked = Date.now() + 5_000
          Storage.prototype.getItem = function (key) {
            const credential = key.includes('credential')
            if (this === localStorage && Date.now() < locked && (answers === null || credential !== (answers === 'credential'))) throw new Error('locked')
            return read.call(this, key)
          }
          Object.assign(window, { storedNow: () => read.call(localStorage, 'nightlight-settings') })
        }, answers)
        await page.goto('/monitor/')
        await onLight(page)
        const stored = () => page.evaluate(() => JSON.parse((window as never as { storedNow: () => string }).storedNow()).settings)
        await page.waitForTimeout(1_500)
        expect(api.rooms).toBe(0)
        expect(await stored()).toMatchObject(own)
        if (on) await expect.poll(() => api.rooms, { timeout: 20_000 }).toBeGreaterThan(0)
        else {
          await page.waitForTimeout(11_000)
          expect(api.rooms).toBe(0)
        }
        expect(await stored()).toMatchObject(own)
        // Locked again too: a tap opens nothing.
        await page.mouse.click(410, 590)
        await expect(page.locator(PARENT_CONTROLS)).toHaveCount(0)
      })
    }
  }

  test('that lost its settings but not its link starts its monitor, but not one switched off by hand', async ({ page }) => {
    const api = await stub(page)
    await seed(page, { [KEY]: JSON.stringify(NURSERY) })
    await page.goto('/')
    await runs(page, api)
    // Where no RiseLight page saves its own settings over these.
    await page.goto('/no-such-page')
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

test.describe('a phone that was set up as a nursery', () => {
  test.use({ serviceWorkers: 'block', viewport: { width: 390, height: 664 }, userAgent: IPHONE })
  const OFF = { ...AS_NURSERY, 'nightlight-settings': JSON.stringify({ version: 3, settings: { monitorEnabled: false, childLock: false } }) }
  const INVITATION = `/join/#i=${'t'.repeat(43)}`
  const answer = (page: Page) => page.context().route('**/family-devices', route => route.fulfill({ json: { devices: [], pending: [] } }))
  const stored = (page: Page) => page.evaluate(key => localStorage.getItem(key), KEY)

  test('uses an invitation to become one that watches, after a clear yes', async ({ page }) => {
    await stub(page)
    await answer(page)
    await seed(page, OFF)
    await page.goto(INVITATION)
    await onLight(page)
    expect(page.url()).not.toContain('ttt')
    await page.getByRole('button', { name: 'Use it to watch instead' }).click()
    await expect(page.getByText('Stop using this phone as a nursery?')).toBeVisible()
    expect(await stored(page)).not.toBeNull()
    await page.getByRole('button', { name: 'Stop, and watch from this phone' }).click()
    await expect(page.getByRole('heading', { name: 'You’re invited to watch a nursery' })).toBeVisible()
    expect(await stored(page)).toBeNull()
    // Closed before asking to join: it opens where it can be linked, not on the light.
    await page.goto('/')
    await expect(page.getByRole('heading', { name: 'Link this phone' })).toBeVisible()
  })

  test('refuses while the nursery is open in another tab, and goes on once that is closed', async ({ page, context }) => {
    await stub(page)
    await answer(page)
    await seed(page, OFF)
    await page.goto('/')
    await onLight(page)
    const second = await context.newPage()
    await second.goto(INVITATION)
    await second.getByRole('button', { name: 'Use it to watch instead' }).click()
    await expect(second.getByText('open in another tab')).toBeVisible()
    expect(await stored(second)).not.toBeNull()
    await page.close()
    await second.getByRole('button', { name: 'Use it to watch instead' }).click()
    await second.getByRole('button', { name: 'Stop, and watch from this phone' }).click()
    await expect(second.getByRole('heading', { name: 'You’re invited to watch a nursery' })).toBeVisible()
    expect(await stored(second)).toBeNull()
  })

  test('can also do it from its settings, and stays one without a yes', async ({ page }) => {
    await stub(page)
    await answer(page)
    await seed(page, OFF)
    await page.goto('/')
    await onLight(page)
    const open = async () => {
      await page.mouse.click(195, 500)
      await page.getByRole('button', { name: 'Open settings' }).click()
      await page.getByRole('button', { name: /^Devices/ }).click()
      await page.getByRole('button', { name: 'Use it to watch instead' }).click()
    }
    await open()
    await page.getByRole('button', { name: 'Keep it as a nursery' }).click()
    expect(await stored(page)).not.toBeNull()
    await page.getByRole('button', { name: 'Use it to watch instead' }).click()
    await page.getByRole('button', { name: 'Stop, and watch from this phone' }).click()
    await expect(page.getByRole('heading', { name: 'Link this phone' })).toBeVisible()
    expect(await stored(page)).toBeNull()
  })

  test('goes on as a nursery when nobody answers', async ({ page }) => {
    const api = await stub(page)
    await seed(page, AS_NURSERY)
    await page.goto(INVITATION)
    await runs(page, api)
    // Its child lock is on: nothing here changes it.
    await expect(page.getByText('hold the top-right corner for 2 seconds')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Use it to watch instead' })).toHaveCount(0)
    expect(await stored(page)).not.toBeNull()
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

for (const touch of [false, true]) {
  test(`an iPad on which “Watch a room” was tapped${touch ? ' and a code begun' : ''} waits while the code is fetched, and goes to the light once nobody is there`, async ({ page }) => {
    await page.clock.install()
    await page.goto('/')
    await page.getByRole('button', { name: 'Watch a room' }).click()
    await expect(page.getByRole('heading', { name: 'Link this phone' })).toBeVisible()
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 5_000))
    await page.clock.runFor(15 * 60_000)
    if (touch) await page.getByLabel('Code from that phone').fill('RL-7K')
    if (touch) await page.getByLabel('Code from that phone').press('2')
    await page.clock.runFor(touch ? 19 * 60_000 : 4 * 60_000)
    await expect(page.getByLabel('Code from that phone')).toHaveValue(touch ? 'RL-7K2' : '')
    await letTimePass(page, 60_000 + 5_000)
    await onLight(page)
    await expect(page.locator(PARENT_CONTROLS)).toHaveCount(0)
  })
}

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
    await page.getByLabel('Code from Safari').fill('RL-7K2M9-QXDPA')
    await page.getByRole('button', { name: 'Continue' }).click()
    await expect(page.getByRole('heading', { name: 'Add this phone' })).toBeVisible()
  })
})

for (const icon of [false, true]) {
  test.describe(icon ? 'an unlinked phone, from its Home Screen icon,' : 'an unlinked phone', () => {
    test.use({ serviceWorkers: 'block', viewport: { width: 390, height: 844 }, userAgent: IPHONE })
    test.beforeEach(async ({ page }) => {
      await stub(page)
      if (icon) await page.addInitScript(() => Object.defineProperty(navigator, 'standalone', { value: true }))
    })
    const heading = icon ? 'Link this icon once' : 'Link this phone'
    const chooseLight = async (page: Page) => {
      for (const address of ['/', '/start/', '/link/', '/monitor/']) {
        await page.goto(address)
        await expect(page.getByRole('heading', { name: heading })).toBeVisible()
      }
      await page.getByRole('button', { name: 'Use as a night light instead' }).click()
      await onLight(page)
      for (const address of ['/', '/start/', '/link/', '/monitor/']) {
        await page.goto(address)
        await onLight(page)
      }
    }

    test('gets from “Link this phone” to its light for good after “Watch a room”, and back by its settings', async ({ page }) => {
      await page.goto('/')
      await page.getByRole('button', { name: 'Watch a room' }).click()
      await expect(page.getByRole('heading', { name: heading })).toBeVisible()
      await chooseLight(page)
      await page.getByRole('button', { name: 'Settings' }).click()
      await page.locator('[data-section="devices"]').click()
      await page.getByRole('link', { name: 'Watch a room on this device' }).click()
      await expect(page.getByRole('heading', { name: heading })).toBeVisible()
    })

    test('that used the light but never chose it is asked, and gets back to that light, for good or when left alone', async ({ page }) => {
      await page.clock.install()
      await seed(page, { 'nightlight-settings': settings(false), 'riselight-onboarded': '1', 'riselight-lock-default-v2': '1' })
      await page.goto('/')
      await expect(page.getByTestId('start-question')).toBeVisible()
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 5_000))
      await letTimePass(page, 120_000)
      await onLight(page)
      await page.reload()
      await onLight(page)
      // A new visit, as from its icon.
      await page.evaluate(() => sessionStorage.removeItem('riselight-light-visit'))
      await page.goto('/')
      await page.getByRole('button', { name: 'Put it in a child’s room' }).click()
      await onLight(page)
      await page.evaluate(() => sessionStorage.removeItem('riselight-light-visit'))
      await page.goto('/')
      await onLight(page)
    })

    for (const how of ['leaves its family', 'was signed out']) {
      test(`that ${how} gets back to its own schedule`, async ({ page }) => {
        const own = JSON.stringify({ version: 3, settings: { monitorEnabled: false, schedule: Array.from({ length: 7 }, () => ({ okayTime: '06:15', bedtime: '20:05' })) } })
        await seed(page, { ...AS_NURSERY, [KEY]: JSON.stringify(PARENT), 'nightlight-settings': own })
        if (how === 'was signed out') await signedOut(page)
        await page.goto('/')
        if (how === 'was signed out') await page.getByRole('button', { name: 'Link this phone again' }).click()
        else {
          await page.getByRole('button', { name: 'More' }).click()
          await page.getByRole('button', { name: 'Leave this family' }).click()
          await page.getByRole('button', { name: 'Leave', exact: true }).click()
        }
        await expect(page.getByRole('heading', { name: heading })).toBeVisible({ timeout: 15_000 })
        await chooseLight(page)
        expect(await page.evaluate(() => JSON.parse(localStorage.getItem('nightlight-settings')!).settings.schedule[3].okayTime)).toBe('06:15')
      })
    }
  })
}

test('a phone removed from its family is told so, and shown the way back', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 })
  await stub(page)
  await signedOut(page)
  await seed(page, { ...AS_NURSERY, [KEY]: JSON.stringify(PARENT) })
  await page.goto('/monitor/')
  await expect(page.getByRole('alert').filter({ hasText: 'This phone was signed out' })).toBeVisible({ timeout: 15_000 })
  await page.getByRole('button', { name: 'None of my phones work' }).click()
  await page.getByRole('button', { name: 'Back' }).click()
  expect(await page.evaluate(key => localStorage.getItem(key), KEY)).not.toBeNull()
  await page.getByRole('button', { name: 'Link this phone again' }).click()
  await expect(page.getByRole('heading', { name: 'Link this phone' })).toBeVisible({ timeout: 15_000 })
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
