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
/** As in the app, whose first screen asks. Its storage here is the browser's. */
const asApp = (page: Page) => page.addInitScript(() => Object.assign(window, { CapacitorCustomPlatform: { name: 'test', plugins: {} } }))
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

for (const address of ['/', '/monitor/', '/link/']) {
  test(`an unknown device left alone at ${address}${address === '/' ? ' in the app' : ''} goes to the light after two minutes, for good`, async ({ page }) => {
    if (address === '/') await asApp(page)
    await page.clock.install()
    await page.goto(address)
    await expect(page.getByRole('heading', { name: address === '/' ? 'What is this device for?' : 'Link this computer' })).toBeVisible()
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
  await asApp(page)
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
    await asApp(page)
    await page.clock.install()
    await page.goto('/')
    await page.getByRole('button', { name: 'Watch a room' }).click()
    await expect(page.getByRole('heading', { name: 'Link this computer' })).toBeVisible()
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
  await asApp(page)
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
    await asApp(page)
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
    await page.goto('/link/')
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
    /** From the link screen. The addresses for watching still lead there. */
    const chooseLight = async (page: Page) => {
      await page.getByRole('button', { name: 'Use as a night light instead' }).click()
      await onLight(page)
      for (const address of ['/', '/start/']) {
        await page.goto(address)
        await onLight(page)
      }
      for (const address of ['/link/', '/monitor/']) {
        await page.goto(address)
        await expect(page.getByRole('heading', { name: heading })).toBeVisible()
      }
      await page.goto('/')
      await onLight(page)
    }

    test('gets from “Link this phone” to its light for good, and back by its settings', async ({ page }) => {
      await page.goto('/monitor/')
      await expect(page.getByRole('heading', { name: heading })).toBeVisible()
      await chooseLight(page)
      await page.mouse.click(195, 500)
      await page.getByRole('button', { name: 'Open settings' }).click()
      await page.locator('[data-section="devices"]').click()
      await page.getByRole('link', { name: 'Watch a room on this device' }).click()
      await expect(page.getByRole('heading', { name: heading })).toBeVisible()
    })

    test('that used the light opens on it', async ({ page }) => {
      await seed(page, { 'nightlight-settings': settings(false), 'riselight-onboarded': '1', 'riselight-lock-default-v2': '1' })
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
  await expect(page.getByRole('heading', { name: 'Link this computer' })).toBeVisible({ timeout: 15_000 })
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

test('in the app, a phone that used the light but never chose it is asked, and stays there through a reload when left alone', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.addInitScript(agent => Object.defineProperty(navigator, 'userAgent', { value: agent }), IPHONE)
  await asApp(page)
  await stub(page)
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

const MAC = [1440, 900] as const
const SIZES = { Mac: MAC, iPad: [820, 1180], iPhone: [390, 664] } as const
const first = (page: Page) => page.getByTestId('first-visit')
const stored = (page: Page, key: string) => page.evaluate(key => localStorage.getItem(key), key)
const toMonitor = async (page: Page) => {
  await page.getByRole('button', { name: 'Open settings' }).click()
  await page.locator('button[data-section="nurseries"]').click()
}

for (const [device, [width, height]] of Object.entries(SIZES)) {
  test(`a new visitor on a ${device} sees the light at once, by day, sets their times, and finds the monitor in Settings`, async ({ page }) => {
    await page.setViewportSize({ width, height })
    await stub(page)
    await page.goto('/?clock=14:00')
    await expect(first(page)).toContainText('Your night light is on')
    expect(path(page)).toBe('/')
    await expect(page.getByTestId('start-question')).toHaveCount(0)
    await expect(first(page)).not.toContainText(/monitor|camera/i)
    await first(page).getByRole('button', { name: 'How it works' }).click()
    const help = page.getByTestId('how-it-works')
    await expect(help.locator('[data-stage]')).toHaveCount(4)
    await expect(help).toContainText('“Almost time” still means rest in bed.')
    await help.getByRole('button', { name: 'Got it' }).click()
    await expect(help).toHaveCount(0)
    await first(page).getByRole('button', { name: /Set tonight/ }).click()
    const edit = (stage: string) => page.locator(`.tonight button[data-stage="${stage}"]`).click()
    await edit('night')
    await page.getByLabel('Bedtime', { exact: true }).fill('20:00')
    await edit('awake')
    await page.getByLabel('Start time').fill('06:45')
    await edit('bedtime')
    await page.getByRole('radio', { name: 'Off' }).check()
    await page.getByRole('button', { name: 'Save times' }).click()
    await expect(first(page)).toHaveCount(0)
    const controls = page.locator(PARENT_CONTROLS)
    for (const time of ['Skipped', '8:00 PM', '6:15 AM', '6:45 AM']) await expect(controls).toContainText(time)
    await expect.poll(async () => JSON.parse((await stored(page, 'nightlight-settings'))!).settings).toMatchObject({ windDownMinutes: 0, childLock: false, monitorEnabled: false })
    expect(await stored(page, KEY)).toBeNull()

    await toMonitor(page)
    await expect(page.getByRole('button', { name: /^Set up this room/ })).toBeVisible()
    await page.getByRole('button', { name: /^Watch a room on iPhone/ }).click()
    await expect(page.getByTestId('watch-steps')).toBeVisible()
    expect(await stored(page, KEY)).toBeNull()
    // From here on it keeps to the times: dark by day, and no first screen.
    await page.goto('/?clock=14:00')
    await onLight(page)
    await expect(first(page)).toHaveCount(0)
  })
}

test('the first screen goes on through a reload, and after Turn off never comes back', async ({ page }) => {
  await stub(page)
  await page.goto('/?clock=14:00')
  await expect(first(page)).toBeVisible()
  await page.reload()
  await expect(first(page)).toBeVisible()
  await first(page).getByRole('button', { name: 'Turn off' }).click()
  await expect(first(page)).toHaveCount(0)
  for (let times = 0; times < 2; times++) {
    await page.goto('/?clock=14:00')
    await onLight(page)
    await expect(first(page)).toHaveCount(0)
    await page.evaluate(() => sessionStorage.clear())
  }
})

test('the first screen goes dark after ten minutes although a child touches it, and a tap brings it back for ten more', async ({ page }) => {
  await stub(page)
  await page.clock.install()
  await page.goto('/?clock=14:00')
  await expect(first(page)).toBeVisible()
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 5_000))
  for (let times = 0; times < 2; times++) {
    await page.clock.runFor(8 * 60_000)
    await page.locator('.first__picture').click()
    await expect(first(page)).toBeVisible()
    await page.clock.runFor(2 * 60_000)
    await expect(first(page)).toHaveCount(0)
    await expect(page.locator('.light-layer')).toHaveCSS('opacity', '0')
    await page.mouse.click(200, 300)
    await expect(first(page)).toBeVisible()
  }
  // Lit by a tap only: a reload is dark.
  await page.reload()
  await onLight(page)
  await expect(first(page)).toHaveCount(0)
})

test.describe('a first screen that went dark and was then locked', () => {
  test.use({ viewport: { width: 820, height: 1180 } })
  const TURN_ON = { name: 'Turn on', exact: true }
  const holdCorner = async (page: Page) => {
    const box = (await page.locator(CORNER).boundingBox())!
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await page.mouse.down()
    await page.clock.runFor(2_000)
    await page.mouse.up()
  }
  const isLocked = async (page: Page) => {
    await page.clock.runFor(1_000)
    expect(JSON.parse((await stored(page, 'nightlight-settings'))!).settings.childLock).toBe(true)
  }
  const freeze = async (page: Page) => page.clock.pauseAt(await page.evaluate(() => Date.now() + 5_000))
  const darkAndLocked = async (page: Page, clock = '14:00') => {
    await stub(page)
    await page.clock.install()
    await page.goto(`/?clock=${clock}`)
    await expect(first(page)).toBeVisible()
    await freeze(page)
    await page.clock.runFor(10 * 60_000)
    await expect(first(page)).toHaveCount(0)
    await holdCorner(page)
    await isLocked(page)
  }
  const childGetsNowhere = async (page: Page) => {
    await page.mouse.click(410, 400)
    await page.clock.runFor(1_000)
    await expect(first(page)).toHaveCount(0)
    await expect(page.locator(PARENT_CONTROLS)).toHaveCount(0)
  }

  for (const reloaded of [false, true]) {
    test(`gives a child only the lamp, and the corner opens the controls${reloaded ? ', also after a reload' : ''}`, async ({ page }) => {
      await darkAndLocked(page)
      if (reloaded) {
        await page.reload()
        await onLight(page)
        await freeze(page)
      }
      await childGetsNowhere(page)
      await page.getByRole('button', TURN_ON).click()
      await expect(page.locator('.light-layer')).not.toHaveCSS('opacity', '0')
      await childGetsNowhere(page)
      await holdCorner(page)
      await expect(page.locator(PARENT_CONTROLS)).toBeVisible()
      await expect(first(page)).toHaveCount(0)
    })
  }

  // Lit from 7:10 PM to 8 AM.
  for (const [what, clock, before, after] of [['starts', '18:55', 'dark', 'lit'], ['ends', '07:45', 'lit', 'dark']]) {
    test(`stays away when the plan’s own light ${what}`, async ({ page }) => {
      await darkAndLocked(page, clock)
      const offered = page.getByRole('button', TURN_ON)
      await expect(offered).toHaveCount(before === 'dark' ? 1 : 0)
      await page.clock.runFor(8 * 60_000)
      await expect(offered).toHaveCount(after === 'dark' ? 1 : 0)
      await childGetsNowhere(page)
      if (after === 'dark') await offered.click()
      await childGetsNowhere(page)
    })
  }

  test('goes at once when the screen is locked in another tab', async ({ page, context }) => {
    await stub(page)
    await page.goto('/?clock=14:00')
    await expect(first(page)).toBeVisible()
    const other = await context.newPage()
    await other.goto('/?clock=14:00')
    await onLight(other)
    const box = (await other.locator(CORNER).boundingBox())!
    await other.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await other.mouse.down()
    await other.waitForTimeout(2_300)
    await other.mouse.up()
    await expect(first(page)).toHaveCount(0)
    await page.reload()
    await onLight(page)
    await page.waitForTimeout(1_000)
    await expect(first(page)).toHaveCount(0)
  })
})

for (const size of ['100%', '150%', '200%']) {
  test(`the buttons under the parent controls are whole on a small phone, letters at ${size}`, async ({ page }) => {
    await stub(page)
    for (const [width, height] of [[320, 568], [568, 320]]) {
      await page.setViewportSize({ width, height })
      // With a sound chosen there is one button more.
      for (const sound of ['none', 'rain']) {
        // Where no RiseLight page saves its own settings over these.
        await page.goto('/no-such-page')
        await page.evaluate(sound => {
          localStorage.clear()
          localStorage.setItem('riselight-onboarded', '1')
          localStorage.setItem('nightlight-settings', JSON.stringify({ version: 3, settings: { childLock: false, monitorEnabled: false, ambientSound: sound } }))
        }, sound)
        await page.goto('/?clock=14:00')
        await onLight(page)
        await page.evaluate(size => { document.documentElement.style.fontSize = size }, size)
        await page.mouse.click(width / 2, height / 2)
        const buttons = page.locator('.corners button')
        await expect(buttons.last()).toHaveText('Done')
        await expect(buttons).toHaveCount(sound === 'rain' ? 4 : 3)
        for (const button of await buttons.all()) await expect(button).toBeInViewport({ ratio: 0.99 })
      }
    }
  })
}

test.describe('no light and no first screen by themselves', () => {
  test.use({ serviceWorkers: 'block' })
  const dark = async (page: Page) => {
    await onLight(page)
    await page.waitForTimeout(1_500)
    await expect(first(page)).toHaveCount(0)
    await expect(page.getByTestId('start-question')).toHaveCount(0)
  }
  for (const [what, items] of Object.entries<Record<string, string>>({
    'a nursery': AS_NURSERY,
    'a nursery that lost its settings': { [KEY]: JSON.stringify(NURSERY) },
    'a nursery that lost its link': { 'nightlight-settings': settings(true) },
    'a light with a child lock': { 'nightlight-settings': settings(false) },
    'a device with no more than a name left': { 'riselight-nursery-name-v1': '{}' }
  })) {
    test(`${what}, by day, also after a reload`, async ({ page }) => {
      await stub(page)
      await seed(page, items)
      await page.goto('/?clock=14:00')
      await dark(page)
      await page.reload()
      await dark(page)
    })
  }
  test('storage that can’t be read: dark, until somebody taps Turn on', async ({ page }) => {
    await page.addInitScript(() => Object.defineProperty(window, 'localStorage', { get: () => { throw new DOMException('denied', 'SecurityError') } }))
    await page.goto('/?clock=14:00')
    await dark(page)
    await page.getByRole('button', { name: 'Turn on', exact: true }).click()
    await expect(page.getByRole('button', { name: 'Turn on', exact: true })).toHaveCount(0)
  })
})

test.describe('a nursery in a browser that no phone is linked to', () => {
  test.use({ serviceWorkers: 'block', viewport: { width: MAC[0], height: MAC[1] } })

  for (const unfinished of [false, true]) {
    test(`${unfinished ? 'left in the middle of its set-up, ' : ''}becomes just a night light by its own choice, and can then join a family`, async ({ page }) => {
      await stub(page)
      await page.context().route('**/family-devices', route => route.fulfill({ json: { devices: [], pending: [] } }))
      await seed(page, {
        ...AS_NURSERY,
        'nightlight-settings': JSON.stringify({ version: 3, settings: { monitorEnabled: false, childLock: false } }),
        ...(unfinished ? { 'riselight-nursery-unfinished-v1': 'pad' } : {})
      })
      await page.goto('/monitor/')
      await onLight(page)
      await page.mouse.click(720, 450)
      await expect(page.getByTestId('unwatched')).toBeVisible()
      expect(await stored(page, KEY)).not.toBeNull()
      await page.getByRole('button', { name: 'Just a night light' }).click()
      await expect(page.getByTestId('unwatched')).toHaveCount(0)
      expect(await stored(page, KEY)).toBeNull()
      await page.goto('/')
      await onLight(page)
      await expect(first(page)).toHaveCount(0)
      await page.goto('/monitor/')
      await expect(page.getByRole('heading', { name: 'Link this computer' })).toBeVisible()
    })
  }
})

test('the question and the link screen fit small screens and larger text', async ({ page }) => {
  await asApp(page)
  for (const viewport of [{ width: 320, height: 568 }, { width: 568, height: 320 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(viewport)
    for (const shown of ['question', 'link'] as const) {
      await page.goto('/')
      await expect(page.getByTestId('start-question')).toBeVisible()
      if (shown === 'link') {
        await page.getByRole('button', { name: 'Watch a room' }).click()
        await expect(page.getByTestId('link-phone')).toBeVisible()
      }
      await fits(page, '.join-page', '.join-card button, .join-card a')
      await page.evaluate(() => localStorage.clear())
    }
  }
})

for (const [width, height] of [[320, 568], [568, 320], [390, 844], [844, 390], [820, 1180], [1180, 820], [1440, 900]]) {
  test(`the first screen shows the whole picture, clear of the words, at ${width} by ${height}, also with larger text`, async ({ page }) => {
    await page.setViewportSize({ width, height })
    await page.goto('/?clock=14:00')
    for (const size of ['100%', '150%', '200%']) {
      await page.evaluate(size => { document.documentElement.style.fontSize = size }, size)
      await page.getByTestId('first-visit').evaluate(el => el.scrollTo(0, 0))
      await expect(page.locator('.first__picture')).toBeInViewport({ ratio: 0.99 })
      const picture = (await page.locator('.first__picture').boundingBox())!
      const words = (await page.locator('.first__words').boundingBox())!
      expect(Math.abs(picture.width - picture.height)).toBeLessThan(1)
      expect(words.y >= picture.y + picture.height || words.x >= picture.x + picture.width).toBe(true)
      await fits(page, '.first', '.first button', size)
    }
    await first(page).getByRole('button', { name: 'How it works' }).click()
    await fits(page, '.help', '.help button')
    await page.getByTestId('how-it-works').getByRole('button', { name: 'Got it' }).click()
    await first(page).getByRole('button', { name: /Set tonight/ }).click()
    await fits(page, '.first', '.tonight button, .tonight input')
  })
}

const fits = async (page: Page, scroller: string, controls: string, size = '150%') => {
  await page.evaluate(size => { document.documentElement.style.fontSize = size }, size)
  for (const control of await page.locator(controls).all()) {
    // To the middle: at the very edge, a pixel of rounding counts against a small control.
    await control.evaluate(element => element.scrollIntoView({ block: 'center' }))
    await expect(control).toBeInViewport({ ratio: 0.99 })
  }
  expect(await page.evaluate(scroller => document.querySelector(scroller)!.scrollWidth <= innerWidth, scroller)).toBe(true)
}
