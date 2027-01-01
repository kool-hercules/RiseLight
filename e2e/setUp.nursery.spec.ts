import { expect, test, type Page } from './fixtures'
import { PARENT_CONTROLS } from './helpers'
import { openNursery } from './nursery/open'
import { outOfReach } from './watching/sight'

// An iPad on which nothing is set up, from its light to a room parents can
// watch, in the page of e2e/nursery (a stand-in camera and LiveKit). The
// monitor API is stubbed here.

const PANEL = '[data-testid=nursery-set-up]'
const LONG = 'Maximiliana-Alexandrina Montgomeryshire'
const IPAD = { deviceId: 'ipad', secret: 's'.repeat(43), role: 'monitor', monitorId: 'temp', householdId: 'own', displayName: 'Nursery device' }
const SCREENS = { 'iPad': [820, 1180], 'iPad on its side': [1180, 820], 'phone': [390, 664], 'small phone': [320, 568], 'small phone on its side': [568, 320] } as const

test.describe.configure({ timeout: 90_000 })
/** For 16 minutes of the page's time, on a busy computer. */
const LONG_RUN_MS = 300_000

const open = async (page: Page, { room = 'Blue room', ...scene }: Parameters<typeof openNursery>[1] & { room?: string } = {}) => {
  await openNursery(page, { fresh: true, ...scene })
  const api = { made: 0, codes: 0, claim: null as object | null, first: [] as object[], moved: false, linked: false, down: false }
  const claim = { id: 'r1', nurseryName: room, fingerprint: '482 109', replaces: true, familyName: '', requestedBy: 'Parent iPhone', approvedHere: false }
  await page.route(/\/(monitor-bootstrap|nursery-claims|pairing-invites|pairing-requests|family-devices|nurseries)\b/, route => {
    if (route.request().resourceType() !== 'fetch') return route.fallback()
    const url = new URL(route.request().url())
    const post = route.request().method() === 'POST'
    if (api.down) return route.fulfill({ status: 503, json: { error: 'down' } })
    if (url.pathname.endsWith('/monitor-bootstrap')) {
      api.made++
      return route.fulfill({ status: 201, json: { credential: IPAD, monitor: { id: 'temp', displayName: 'Fox nursery' } } })
    }
    if (url.pathname.endsWith('/r1')) {
      api.claim = { ...claim, approvedHere: true }
      return route.fulfill({ json: { status: 'confirm' } })
    }
    if (url.pathname.endsWith('/p1')) {
      api.first = []
      api.linked = true
      return route.fulfill({ json: { status: 'approved', deviceId: 'phone', role: 'owner' } })
    }
    if (url.pathname.endsWith('/nursery-claims')) {
      if (post) return route.fulfill({ status: 201, json: { claim: `${'c'.repeat(42)}${++api.codes}`, qrPayload: '', expiresAt: '', expiresInSeconds: 300 } })
      return route.fulfill({ json: api.moved
        ? { householdId: 'home', familyName: '', nursery: { id: 'blue', displayName: room }, pending: null }
        : { householdId: 'own', familyName: '', nursery: { id: 'temp', displayName: 'Fox nursery' }, pending: api.claim } })
    }
    if (url.pathname.endsWith('/pairing-invites')) return route.fulfill({ status: 201, json: { invite: 'i', qrPayload: `https://riselight.test/monitor/?invite=${'i'.repeat(43)}`, expiresAt: '', expiresInSeconds: 300 } })
    if (url.pathname.endsWith('/family-devices')) {
      const phones = api.moved || api.linked ? [{ id: 'phone', displayName: 'Parent iPhone', role: 'owner', revokedAt: null }] : []
      return route.fulfill({ json: { devices: phones, pending: api.first } })
    }
    const id = api.moved ? 'blue' : 'temp'
    return route.fulfill({ json: { familyName: '', homeNurseryId: id, canManage: false, nurseries: [{ id, displayName: api.moved ? room : 'Fox nursery', online: true }] } })
  })
  return { ...api, api, ask: () => { api.claim = claim }, askFirst: () => { api.first = [{ id: 'p1', displayName: 'Parent iPhone', fingerprint: '730 455', status: 'pending', purpose: 'nursery_pairing', createdAt: '2027-01-11T22:00:00Z' }] } }
}
const panel = (page: Page) => page.locator(PANEL)
const reveal = async (page: Page) => {
  await page.locator('.night-light').click({ position: { x: 150, y: 250 } })
  await expect(page.locator(PARENT_CONTROLS)).toBeVisible()
}
/** A light on which nothing was begun yet keeps the monitor in its settings. */
const toSetUp = async (page: Page) => {
  const setUp = page.getByRole('button', { name: 'Set up baby monitor' })
  if (await setUp.count()) return setUp.click()
  await page.getByRole('button', { name: 'Open settings' }).click()
  await page.locator('button[data-section="nurseries"]').click()
  await page.getByRole('button', { name: /^Set up this room/ }).click()
}
const start = async (page: Page) => {
  await reveal(page)
  await toSetUp(page)
}
/** The page's clock runs until this title is on screen. */
const until = async (page: Page, title: string | RegExp) => {
  await expect(async () => {
    await page.clock.runFor(1_000)
    await expect(panel(page).getByRole('heading', { name: title })).toBeVisible({ timeout: 300 })
  }).toPass({ timeout: 30_000 })
}
const tap = (page: Page, name: string) => panel(page).getByRole('button', { name, exact: true }).click()

test('an iPad gets its room back: a code, the number, the phone’s confirmation, and Safari’s last step', async ({ page }) => {
  const { api, ask } = await open(page, { justOpened: true })
  await reveal(page)
  await expect(page.getByTestId('monitor-line')).toHaveCount(0)
  await toSetUp(page)
  await until(page, 'Scan this with the phone you watch on')
  await expect(panel(page).getByAltText('One-time code that sets up this device')).toBeVisible()
  expect(api.made).toBe(1)
  ask()
  await until(page, 'Use this iPad for Blue room?')
  await expect(panel(page)).toContainText('Asked by Parent iPhone')
  await expect(panel(page)).toContainText('482 109')
  await expect(panel(page)).toContainText('It takes the place of the device there now.')
  await tap(page, 'Approve')
  await until(page, 'Now confirm on Parent iPhone')
  await expect(panel(page)).toContainText('Nothing has changed yet.')
  api.moved = true
  await until(page, 'Blue room is connected')
  await expect(panel(page)).toContainText('One last step.')
  await tap(page, 'I set both to Allow')
  await expect(panel(page)).toHaveCount(0)
  const plate = page.getByTestId('nameplate')
  await expect(plate).toContainText('Blue room')
  await expect(plate).toContainText('Checking the camera permission')
  await expect(plate).not.toContainText('Fox')
})

test('the very first iPad starts a family, with an approval here', async ({ page }) => {
  const { askFirst } = await open(page, { justOpened: true })
  await start(page)
  await until(page, 'Scan this with the phone you watch on')
  askFirst()
  await until(page, 'Start a new family with Parent iPhone?')
  await expect(panel(page)).toContainText('730 455')
  await expect(panel(page)).toContainText('Phones that watch your other rooms won’t see this one.')
  await tap(page, 'Approve')
  await until(page, 'This room is connected')
})

test('the code renews itself, the screen goes after 15 minutes, and the light is as it was', async ({ page }) => {
  test.setTimeout(LONG_RUN_MS)
  const { api } = await open(page, { justOpened: true })
  await start(page)
  await until(page, 'Scan this with the phone you watch on')
  await expect.poll(() => api.codes).toBe(1)
  await page.clock.runFor(8 * 60_000)
  await expect.poll(() => api.codes).toBe(2)
  await expect(panel(page)).toBeVisible()
  await page.clock.runFor(8 * 60_000)
  await expect(panel(page)).toHaveCount(0)
  await expect(page.getByTestId('nameplate')).toHaveCount(0)
  await nothingLeft(page)
})

/** No identity, no name, no monitor: as before the set-up. */
const nothingLeft = async (page: Page) => {
  await page.clock.runFor(1_000)
  await expect.poll(() => page.evaluate(() => [
    localStorage.getItem('riselight_riselight-monitor-credential-v1'),
    localStorage.getItem('riselight-nursery-unfinished-v1'),
    JSON.parse(localStorage.getItem('nightlight-settings') ?? '{"settings":{"monitorEnabled":false}}').settings.monitorEnabled
  ])).toEqual([null, null, false])
}

test('Cancel, and Escape, bring the light back and leave no hidden nursery', async ({ page }) => {
  const { api } = await open(page, { justOpened: true })
  for (const leave of [() => tap(page, 'Cancel'), () => page.keyboard.press('Escape')]) {
    await start(page)
    await until(page, 'Scan this with the phone you watch on')
    await leave()
    await expect(panel(page)).toHaveCount(0)
    await expect(page.getByTestId('nameplate')).toHaveCount(0)
    await nothingLeft(page)
  }
  // The second set-up went on with the first one's identity: a new one counts at the server.
  expect(api.made).toBe(1)
})

/** Nobody has set this up: the light says nothing of a monitor. */
const isLight = async (page: Page) => {
  await page.clock.runFor(10_000)
  await expect(page.locator('.night-light')).toBeVisible()
  await expect(panel(page)).toHaveCount(0)
  await expect(page.getByText('Nobody can watch.')).toHaveCount(0)
  await expect(page.getByTestId('nameplate')).toHaveCount(0)
}

test('a reload in the middle leaves no warning on the child’s light', async ({ page }) => {
  await open(page, { justOpened: true })
  await start(page)
  await until(page, 'Scan this with the phone you watch on')
  await page.reload()
  await isLight(page)
})

test('neither does Cancel while the iPad’s identity is still on its way', async ({ page }) => {
  await open(page, { justOpened: true })
  let arrive!: () => void
  const held = new Promise<void>(resolve => { arrive = resolve })
  let answered = false
  await page.route('**/monitor-bootstrap', async route => { await held; await route.fallback(); answered = true })
  await start(page)
  await until(page, 'Scan this with the phone you watch on')
  await expect(panel(page)).toContainText('Making a new code…')
  await tap(page, 'Cancel')
  arrive()
  await expect.poll(() => answered).toBe(true)
  await page.waitForTimeout(500)
  await nothingLeft(page)
  await isLight(page)
})

test('a nursery that lost its setup goes on warning until somebody switches it off', async ({ page }) => {
  test.setTimeout(LONG_RUN_MS)
  await open(page, { justOpened: true })
  await page.evaluate(() => {
    localStorage.setItem('nightlight-settings', JSON.stringify({ version: 3, settings: { monitorEnabled: true, childLock: false } }))
  })
  await page.reload()
  const warns = async () => {
    await page.clock.runFor(10_000)
    await expect(panel(page)).toHaveCount(0)
    await expect(page.getByTestId('nameplate')).toContainText('Not set up')
    await expect(page.getByTestId('nameplate')).toContainText('Nobody can watch.')
  }
  await warns()
  await start(page)
  await until(page, 'Scan this with the phone you watch on')
  await tap(page, 'Cancel')
  await warns()
  await start(page)
  await until(page, 'Scan this with the phone you watch on')
  await page.reload()
  await warns()
  await start(page)
  await until(page, 'Scan this with the phone you watch on')
  await page.clock.runFor(16 * 60_000)
  await warns()

  await reveal(page)
  await page.getByRole('button', { name: 'Open settings' }).click()
  await page.locator('[data-section="nurseries"]').click()
  const monitor = page.getByRole('switch', { name: 'Baby monitor' })
  await expect(monitor).toBeChecked()
  await monitor.click()
  // Just a night light again, which offers to set the room up.
  await expect(page.getByRole('button', { name: /^Set up this room/ })).toBeVisible()
  await expect(panel(page)).toHaveCount(0)
  await page.clock.runFor(1_000)
  await page.reload()
  await isLight(page)
})

test('a second tab opened in the middle can’t leave the finished nursery off', async ({ page, context }) => {
  const { api, ask } = await open(page, { justOpened: true })
  await start(page)
  await until(page, 'Scan this with the phone you watch on')
  ask()
  await until(page, 'Use this iPad for Blue room?')

  const second = await context.newPage()
  // What is stored is the first tab's, not a new device's.
  await second.addInitScript(() => sessionStorage.setItem('seeded', '1'))
  await open(second)
  for (let times = 0; times < 5; times++) {
    await second.clock.runFor(3_000)
    await second.waitForTimeout(100)
  }

  await page.bringToFront()
  await tap(page, 'Approve')
  await until(page, 'Now confirm on Parent iPhone')
  api.moved = true
  await until(page, 'Blue room is connected')
  await second.close()
  await page.clock.runFor(1_000)
  await page.reload()
  await page.clock.runFor(5_000)
  await expect(page.getByTestId('nameplate')).toContainText('Blue room')
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('nightlight-settings')!).settings.monitorEnabled)).toBe(true)
})

test.describe('a tab from before another one finished setting this iPad up', () => {
  /** The old tab, still with its light, and the one that is a nursery by now. */
  const both = async (page: Page) => {
    const old = await open(page, { justOpened: true })
    const other = await page.context().newPage()
    await other.addInitScript(() => sessionStorage.setItem('seeded', '1'))
    const { api, ask } = await open(other, { fresh: true, justOpened: true })
    await start(other)
    await until(other, 'Scan this with the phone you watch on')
    ask()
    await until(other, 'Use this iPad for Blue room?')
    await tap(other, 'Approve')
    api.moved = old.api.moved = true
    await until(other, 'Blue room is connected')
    await page.bringToFront()
    await reveal(page)
    return other
  }
  const staysOn = async (page: Page, other: Page) => {
    await page.clock.runFor(1_000)
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem('nightlight-settings')!).settings.monitorEnabled)).toBe(true)
    await other.bringToFront()
    await other.reload()
    await other.clock.runFor(5_000)
    await expect(other.getByTestId('nameplate')).toContainText('Blue room')
  }

  for (const [how, leave] of Object.entries({
    Cancel: (page: Page) => tap(page, 'Cancel'),
    '15 minutes': (page: Page) => page.clock.runFor(16 * 60_000)
  })) {
    test(`leaves the nursery on after a set-up of its own: ${how}`, async ({ page }) => {
      test.setTimeout(LONG_RUN_MS)
      const other = await both(page)
      await toSetUp(page)
      await until(page, 'Scan this with the phone you watch on')
      await leave(page)
      await expect(panel(page)).toHaveCount(0)
      await staysOn(page, other)
    })
  }

  test('leaves the nursery on when a setting is changed there', async ({ page }) => {
    const other = await both(page)
    await page.getByRole('button', { name: 'Open settings' }).click()
    await page.locator('button[data-section="sound"]').click()
    const chime = page.getByRole('switch', { name: 'Play a chime when it becomes okay to get up' })
    const was = await chime.isChecked()
    await chime.click()
    await expect(chime).toBeChecked({ checked: !was })
    await page.clock.runFor(1_000)
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem('nightlight-settings')!).settings.chimeEnabled)).toBe(!was)
    await staysOn(page, other)
  })
})

for (const [what, lose] of Object.entries({
  'the settings are erased': () => localStorage.removeItem('nightlight-settings'),
  'everything is erased': () => localStorage.clear(),
  'the settings are damaged': () => localStorage.setItem('nightlight-settings', '{')
})) {
  test(`a running nursery keeps its light when ${what} and another tab is opened`, async ({ page, context }) => {
    await openNursery(page, { justOpened: true })
    await page.evaluate(() => {
      const all = JSON.parse(localStorage.getItem('nightlight-settings')!)
      all.settings.schedule = Array.from({ length: 7 }, () => ({ okayTime: '05:30', bedtime: '19:15' }))
      localStorage.setItem('nightlight-settings', JSON.stringify(all))
    })
    await page.reload()
    await expect(page.getByTestId('nameplate')).toContainText('Checking the camera permission')
    await page.clock.runFor(1_000)

    await page.evaluate(lose)
    const second = await context.newPage()
    await second.addInitScript(() => sessionStorage.setItem('seeded', '1'))
    await openNursery(second, { fresh: true })
    // It saves its defaults, and the nursery hears of that.
    const now = () => page.evaluate(() => JSON.parse(localStorage.getItem('nightlight-settings')!).settings)
    await second.clock.runFor(1_000)
    await second.waitForTimeout(500)
    await page.bringToFront()
    await page.clock.runFor(1_000)

    expect(await now()).toMatchObject({ monitorEnabled: true, schedule: Array.from({ length: 7 }, () => ({ okayTime: '05:30', bedtime: '19:15' })) })
    await expect(page.getByTestId('nameplate')).toContainText('Checking the camera permission')
    await reveal(page)
    await expect(page.locator('.night-light')).toContainText('5:30')
    await expect(page.locator('.night-light')).not.toContainText('7:00')
  })
}

test('an older Safari, without locks or random IDs, gets to the code too', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(crypto, 'randomUUID', { configurable: true, value: undefined })
    Object.defineProperty(navigator, 'locks', { configurable: true, value: undefined })
  })
  await open(page, { justOpened: true })
  await start(page)
  await until(page, 'Scan this with the phone you watch on')
  await expect(panel(page).getByAltText('One-time code that sets up this device')).toBeVisible()
})

test('a set-up whose tab was closed for good leaves no warning in the next one', async ({ page, context }) => {
  await open(page, { justOpened: true })
  await start(page)
  await until(page, 'Scan this with the phone you watch on')
  const second = await context.newPage()
  await second.addInitScript(() => sessionStorage.setItem('seeded', '1'))
  await open(second)
  await second.clock.runFor(5_000)
  await expect(second.getByTestId('nameplate')).toContainText('Not set up')
  await page.close()
  await expect(async () => {
    await second.clock.runFor(2_000)
    await expect(second.getByTestId('nameplate')).toHaveCount(0, { timeout: 300 })
  }).toPass({ timeout: 15_000 })
  await isLight(second)
})

test('another iPad browser says that it is not for overnight use, before and after', async ({ page }) => {
  const { api, ask } = await open(page, { agent: 'Chrome', justOpened: true })
  await start(page)
  await until(page, 'Scan this with the phone you watch on')
  await expect(panel(page)).toContainText('Not for overnight use')
  ask()
  await until(page, 'Use this iPad for Blue room?')
  await tap(page, 'Approve')
  api.moved = true
  await until(page, 'Blue room is connected')
  await expect(panel(page).getByRole('alert')).toContainText('Not for overnight use')
  await expect(panel(page).getByTestId('safari-steps')).toHaveCount(0)
})

for (const [device, [width, height]] of Object.entries(SCREENS)) {
  for (const letters of [1, 1.35]) {
    test(`everything is in reach: ${device}, letters x${letters}`, async ({ page }) => {
      await page.setViewportSize({ width, height })
      const { api, ask } = await open(page, { room: LONG })
      await page.evaluate(size => { document.documentElement.style.fontSize = `${size * 100}%` }, letters)
      const inReach = async () => { expect(await outOfReach(page, PANEL)).toEqual([]) }
      await reveal(page)
      expect(await outOfReach(page, '[aria-label="Parent controls"]')).toEqual([])
      // The buttons at the bottom never lie over what scrolls above them.
      const row = (await page.getByRole('button', { name: 'Open settings' }).boundingBox())!
      const scroller = (await page.locator('.parent-scroll').boundingBox())!
      expect(scroller.y + scroller.height).toBeLessThanOrEqual(row.y)
      expect(row.y + row.height).toBeLessThanOrEqual(height)
      await toSetUp(page)
      await until(page, /^(Allow the camera|Scan this)/)
      await inReach()
      const without = panel(page).getByRole('button', { name: 'Finish setup without it' })
      // The screen goes on by itself once the camera works, perhaps just before this tap.
      if (await without.count()) await without.click({ timeout: 2_000 }).catch(() => undefined)
      await until(page, 'Scan this with the phone you watch on')
      await expect(panel(page).getByRole('img')).toBeVisible()
      await inReach()
      ask()
      await until(page, `Use this iPad for ${LONG}?`)
      await inReach()
      await tap(page, 'Approve')
      await until(page, 'Now confirm on Parent iPhone')
      await inReach()
      api.moved = true
      await until(page, `${LONG} is connected`)
      await inReach()
    })
  }
}
