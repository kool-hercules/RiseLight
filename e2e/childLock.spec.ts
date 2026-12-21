import { expect, test, type Page } from '@playwright/test'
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
    await expect(page.locator(CORNER)).toHaveAttribute('aria-label', /unlock/)
  })

  test('a 2 s corner hold unlocks, without opening the controls', async ({ page }) => {
    await pressCorner(page)
    await page.clock.runFor(1_900)
    await expect(page.locator(CORNER)).toHaveAttribute('aria-label', /unlock/)
    await page.clock.runFor(100)
    await expect(page.locator(CORNER)).toHaveAttribute('aria-label', /to lock/)
    await page.mouse.up()
    await expect(page.locator(PARENT_CONTROLS)).toHaveCount(0)
    // Now unlocked: a tap opens them.
    await page.mouse.click(200, 400)
    await expect(page.locator(PARENT_CONTROLS)).toBeVisible()
  })

  test('a 1.5 s hold does nothing', async ({ page }) => {
    await pressCorner(page)
    await page.clock.runFor(1_500)
    await page.mouse.up()
    await page.clock.runFor(5_000)
    await expect(page.locator(PARENT_CONTROLS)).toHaveCount(0)
    await expect(page.locator(CORNER)).toHaveAttribute('aria-label', /unlock/)
  })
})

test.describe('child lock off (the default)', () => {
  test.beforeEach(async ({ page }) => open(page, {}))

  test('a tap anywhere opens the controls', async ({ page }) => {
    await page.mouse.click(200, 400)
    await expect(page.locator(PARENT_CONTROLS)).toBeVisible()
  })

  test('a 2 s corner hold locks, and does not open the controls on release', async ({ page }) => {
    await pressCorner(page)
    await page.clock.runFor(2_000)
    await page.mouse.up()
    await expect(page.locator(CORNER)).toHaveAttribute('aria-label', /unlock/)
    await expect(page.locator(PARENT_CONTROLS)).toHaveCount(0)
    await page.mouse.click(200, 400)
    await expect(page.locator(PARENT_CONTROLS)).toHaveCount(0)
  })
})
