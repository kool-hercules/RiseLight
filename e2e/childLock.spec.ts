import { expect, test, type Page } from './fixtures'
import { CORNER, PARENT_CONTROLS, seedReturningParent } from './helpers'

// Mid-evening on the default schedule, so the kid screen is lit.
const URL = '/?clock=19:40'

// The page's timers run on Playwright's clock, so holds are stepped exactly
// instead of waited out in real time (a slow CI runner can't stretch a
// 1.5 s press past 2 s).
const open = async (page: Page, settings: Record<string, unknown>): Promise<void> => {
  await seedReturningParent(page, settings)
  await page.clock.install()
  await page.goto(URL)
  await expect(page.locator(CORNER)).toBeAttached()
  // install() keeps time flowing in real time too; freeze it (a few seconds
  // ahead, so it is never in the past by the time the call lands) so runFor()
  // is the only thing that moves it. Nothing is pending on the kid screen.
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 5_000))
}

const pressCorner = async (page: Page): Promise<void> => {
  const box = (await page.locator(CORNER).boundingBox())!
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await page.mouse.down()
}

test.describe('child lock on', () => {
  test.beforeEach(async ({ page }) => open(page, { childLock: true }))

  test('taps do nothing, including a tap on the corner', async ({ page }) => {
    await page.mouse.click(200, 400)
    await page.locator(CORNER).click()
    await page.clock.runFor(5_000)
    await expect(page.locator(PARENT_CONTROLS)).toHaveCount(0)
  })

  test('a 2 s corner hold opens the controls for this visit, then it is locked again', async ({ page }) => {
    await pressCorner(page)
    await page.clock.runFor(1_900)
    await expect(page.locator(PARENT_CONTROLS)).toHaveCount(0)
    await page.clock.runFor(100)
    await expect(page.locator(PARENT_CONTROLS)).toBeVisible()
    await page.mouse.up()
    await expect(page.locator(PARENT_CONTROLS)).toBeVisible()

    // The controls hide on their own; the setting never changed, so taps still do nothing.
    await page.clock.runFor(20_000)
    await expect(page.locator(PARENT_CONTROLS)).toHaveCount(0)
    await page.mouse.click(200, 400)
    await expect(page.locator(PARENT_CONTROLS)).toHaveCount(0)
    await expect(page.locator(CORNER)).toHaveAttribute('aria-label', /open the parent controls/)
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem('nightlight-settings') ?? '{}').settings?.childLock)).toBe(true)
  })

  test('a 1.5 s hold does nothing', async ({ page }) => {
    await pressCorner(page)
    await page.clock.runFor(1_500)
    await page.mouse.up()
    await page.clock.runFor(5_000)
    await expect(page.locator(PARENT_CONTROLS)).toHaveCount(0)
  })
})

test.describe('child lock off (the default)', () => {
  test.beforeEach(async ({ page }) => open(page, {}))

  test('a tap anywhere opens the controls', async ({ page }) => {
    await page.mouse.click(200, 400)
    await expect(page.locator(PARENT_CONTROLS)).toBeVisible()
  })

  test('a 2 s corner hold turns the lock on, and does not open the controls on release', async ({ page }) => {
    await expect(page.locator(CORNER)).toHaveAttribute('aria-label', /to lock the screen/)
    await pressCorner(page)
    await page.clock.runFor(2_000)
    await page.mouse.up()
    await expect(page.locator(CORNER)).toHaveAttribute('aria-label', /open the parent controls/)
    await expect(page.locator(PARENT_CONTROLS)).toHaveCount(0)
    await page.mouse.click(200, 400)
    await expect(page.locator(PARENT_CONTROLS)).toHaveCount(0)
  })
})

test('an install that saved the old default (lock on) comes up unlocked', async ({ page }) => {
  // The previous build saved childLock: true for everyone. No reset marker yet.
  await page.addInitScript(() => {
    if (localStorage.getItem('riselight-onboarded') === null) {
      localStorage.setItem('riselight-onboarded', '1')
      localStorage.setItem('nightlight-settings', JSON.stringify({ version: 3, settings: { childLock: true } }))
    }
  })
  await page.goto(URL)
  await expect(page.locator(CORNER)).toHaveAttribute('aria-label', /to lock the screen/)
  await page.mouse.click(200, 400)
  await expect(page.locator(PARENT_CONTROLS)).toBeVisible()

  // The parent is told once, and "Got it" keeps it gone on the next launch.
  const notice = page.getByTestId('lock-reset-notice')
  await expect(notice).toBeVisible()
  await notice.getByRole('button', { name: 'Got it' }).click()
  await expect(notice).toHaveCount(0)
  await expect(page.locator(PARENT_CONTROLS)).toBeVisible()
  await page.reload()
  // The page must be running before the tap, or nothing is there to hear it.
  await expect(page.locator(CORNER)).toHaveAttribute('aria-label', /to lock the screen/)
  await page.mouse.click(200, 400)
  await expect(page.locator(PARENT_CONTROLS)).toBeVisible()
  await expect(page.getByTestId('lock-reset-notice')).toHaveCount(0)
})
