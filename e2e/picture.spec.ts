import { expect, test } from '@playwright/test'
import { CORNER, PARENT_CONTROLS, seedReturningParent } from './helpers'

// Overnight on the default schedule, so the kid screen shows a picture.
const URL = '/?clock=23:00'
const PAINTED = '.kid-scene__layer'
const LINES = '.kid-scene__svg'

test('settings saved before the choice existed show the painted bunny', async ({ page }) => {
  await seedReturningParent(page)
  await page.goto(URL)
  await expect(page.locator(PAINTED).first()).toBeAttached()
  await expect(page.locator(LINES)).toHaveCount(0)
})

test('a parent can switch to the line drawing, turn the picture off, and back', async ({ page }) => {
  await seedReturningParent(page)
  await page.goto(URL)
  // The corner target renders with the kid screen's tap handling; tap after it.
  await expect(page.locator(CORNER)).toBeAttached()
  await page.mouse.click(200, 400)
  await expect(page.locator(PARENT_CONTROLS)).toBeVisible()
  await page.getByRole('button', { name: 'Open settings' }).click()
  await page.getByTestId('appearance-link').click()
  const picture = page.getByRole('radiogroup', { name: 'Picture' })

  await picture.getByRole('radio', { name: 'Line drawing' }).click()
  await expect(page.locator(LINES)).toBeAttached()
  await expect(page.locator(PAINTED)).toHaveCount(0)

  await picture.getByRole('radio', { name: 'Off' }).click()
  await expect(page.locator(LINES)).toHaveCount(0)
  await expect(page.locator(PAINTED)).toHaveCount(0)

  await picture.getByRole('radio', { name: 'Bunny' }).click()
  await expect(page.locator(PAINTED).first()).toBeAttached()

  // The choice is saved. (Not checked by reloading: the seed script would run
  // again and overwrite it.)
  await picture.getByRole('radio', { name: 'Line drawing' }).click()
  await expect.poll(() => page.evaluate(() =>
    JSON.parse(localStorage.getItem('nightlight-settings') ?? '{}').settings?.sceneStyle
  )).toBe('lines')
})
