import { expect, test, type Page } from './fixtures'
import { openNursery, setTo, watching } from './nursery/open'
import { GREEN, openWatching } from './watching/open'

// What a nursery iPad says between "Allow" and "Ready", in a browser that
// remembers and forgets as WebKit does (nursery/open.ts), and what phones say of it.

const SCREENS = { 'iPad': { width: 820, height: 1180 }, 'iPad on its side': { width: 1180, height: 820 }, 'phone': { width: 390, height: 664 }, 'small phone': { width: 320, height: 568 } }
const MINUTE = 60_000

// Many minutes of the page's clock, which a slow computer takes a while to run through.
test.describe.configure({ timeout: 90_000 })

const plate = (page: Page) => page.getByTestId('nameplate')
const box = (page: Page) => page.getByTestId('allow-capture')
const minutes = (page: Page, left: number) => expect(plate(page)).toContainText(`About ${left} min left.`)
const reveal = (page: Page) => page.locator('.night-light').click({ position: { x: 150, y: 300 } })
/** Longer than a timer may be late: the page looks at its clock every minute. */
const pass = (page: Page, ms: number) => page.clock.runFor(ms)

/** Words cut off, off the side, or out of reach above the top. */
const lost = (page: Page): Promise<string[]> => box(page).evaluate(element => {
  const found: string[] = []
  let scroller = element.parentElement!
  while (!/auto|scroll/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement!
  scroller.scrollTop = 0
  if (scroller.firstElementChild!.getBoundingClientRect().top < scroller.getBoundingClientRect().top - 1) found.push('above the top')
  for (const part of element.querySelectorAll<HTMLElement>('*')) {
    const { left, right } = part.getBoundingClientRect()
    if (left < -1 || right > innerWidth + 1) found.push(`off the side: ${part.textContent}`)
    if (getComputedStyle(part).overflow !== 'visible' && part.scrollWidth > part.clientWidth + 1) found.push(`cut: ${part.textContent}`)
  }
  return found
})

test('counts down to Ready, and says Ready at that moment and not before', async ({ page }) => {
  await openNursery(page, { justOpened: true })
  await expect(plate(page)).toContainText('You can watch now')
  await minutes(page, 11)
  for (let left = 10; left >= 1; left--) {
    await pass(page, MINUTE)
    await minutes(page, left)
  }
  await pass(page, MINUTE - 3_000)
  await expect(plate(page)).not.toContainText('Ready')
  await pass(page, 5_000)
  await expect(plate(page)).toContainText('Ready')
  await reveal(page)
  await expect(box(page)).toHaveCount(0)
})

for (const [what, startOver] of Object.entries({
  'a parent watched': async page => {
    await watching(page, true)
    await expect(plate(page)).toContainText('Streaming')
    await pass(page, 2 * MINUTE)
    await expect(plate(page)).not.toContainText('min left')
    await watching(page, false)
  },
  'the page was hidden': async page => {
    await page.evaluate(() => {
      for (const state of ['hidden', 'visible']) {
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: state })
        document.dispatchEvent(new Event('visibilitychange'))
      }
    })
  },
  'the page was reloaded': async page => { await page.reload() },
  'Monitor went off and on': async page => {
    await reveal(page)
    await page.getByRole('button', { name: 'Open settings' }).click()
    const nurseries = page.locator('[data-section="nurseries"]')
    await nurseries.click()
    const monitor = page.getByRole('switch', { name: 'Baby monitor' })
    await monitor.click()
    await pass(page, 5_000)
    await monitor.click()
    await pass(page, 1_000)
    await expect(box(page)).toContainText('About 11 min left')
    await page.keyboard.press('Escape')
    await page.keyboard.press('Escape')
  }
} satisfies Record<string, (page: Page) => Promise<void>>)) {
  test(`starts the minutes over when ${what}`, async ({ page }) => {
    await openNursery(page, { justOpened: true })
    await pass(page, 5 * MINUTE)
    await minutes(page, 6)
    await startOver(page)
    await pass(page, 1_000)
    await minutes(page, 11)
    // And it really does.
    await pass(page, 7 * MINUTE)
    await expect(plate(page)).not.toContainText('Ready')
    await pass(page, 5 * MINUTE)
    await expect(plate(page)).toContainText('Ready')
  })
}

test('says that Safari may ask again once Safari stops saying "granted", with no minutes, and counts again after Allow', async ({ page }) => {
  await openNursery(page, { justOpened: true, camera: 'prompt', microphone: 'prompt' })
  // Nothing tells Ask from Allow yet, so it claims neither.
  await minutes(page, 11)
  await pass(page, 11 * MINUTE)
  for (let look = 0; look < 2; look++) {
    await expect(plate(page)).toContainText('Safari may ask again')
    await expect(plate(page)).toContainText('You can watch now, but')
    await expect(plate(page)).not.toContainText(/ min |Ready/)
    await pass(page, 7 * MINUTE)
  }
  // Phones hear the word that pages of every age know.
  expect(await page.evaluate(() => (window as unknown as { reported: string }).reported)).toBe('unsure')
  await reveal(page)
  await expect(box(page)).toContainText('You can watch now, but Safari may ask for the camera again.')
  await expect(box(page)).not.toContainText('min left')
  await expect(page.getByTestId('safari-steps')).toBeVisible()
  const done = page.getByRole('button', { name: 'I set both to Allow' })
  await setTo(page, { camera: 'granted' })
  await done.click()
  await expect(box(page)).toContainText('Safari doesn’t allow the microphone for good yet.')
  await setTo(page, { microphone: 'granted' })
  await done.click()
  await expect(box(page)).toContainText('About 11 min left')
  await pass(page, 11 * MINUTE + 2_000)
  await expect(plate(page)).toContainText('Ready')
})

test('notices Allow by itself, and lets go of the steps after two quiet minutes', async ({ page }) => {
  await openNursery(page, { camera: 'prompt', microphone: 'prompt' })
  await expect(plate(page)).toContainText('Safari may ask again')
  await reveal(page)
  await pass(page, 100_000)
  await expect(page.getByTestId('safari-steps')).toBeVisible()
  await pass(page, 21_000)
  await expect(box(page)).toHaveCount(0)
  await setTo(page, { camera: 'granted', microphone: 'granted' })
  await pass(page, 11_000)
  await minutes(page, 11)
})

test('never shows Safari’s steps or a countdown in Chrome on an iPad', async ({ page }) => {
  await openNursery(page, { agent: 'Chrome', justOpened: true, camera: 'prompt', microphone: 'prompt' })
  for (const wait of [0, 12 * MINUTE]) {
    await pass(page, wait)
    await expect(plate(page)).toContainText('This browser may ask again')
    await expect(plate(page)).not.toContainText(' min ')
  }
  await reveal(page)
  await expect(box(page)).toContainText('Not for overnight use')
  await expect(page.getByTestId('safari-steps')).toHaveCount(0)
  await expect(box(page).getByRole('button')).toHaveCount(0)
})

test('speaks of the iPad, not of Safari’s settings, on the Home Screen', async ({ page }) => {
  await openNursery(page, { homeScreen: true, justOpened: true, camera: 'prompt', microphone: 'prompt' })
  await expect(plate(page)).toContainText('Checking that the iPad won’t ask')
  await reveal(page)
  await expect(box(page)).toContainText('from the Home Screen')
  await expect(box(page).getByRole('button')).toHaveCount(0)
  await pass(page, 11 * MINUTE)
  await expect(plate(page)).toContainText('The iPad may ask again')
})

for (const [name, viewport] of Object.entries(SCREENS)) {
  test.describe(name, () => {
    test.use({ viewport })

    test('every word and picture fits, and nothing is bright', async ({ page }) => {
      await openNursery(page, { camera: 'prompt', microphone: 'prompt' })
      await reveal(page)
      const steps = page.getByTestId('safari-steps')
      await expect(steps).toBeVisible()
      expect(await lost(page)).toEqual([])
      const done = page.getByRole('button', { name: 'I set both to Allow' })
      await done.scrollIntoViewIfNeeded()
      await expect(done).toBeInViewport({ ratio: 1 })
      // Relative luminance: black is 0, white 1.
      const brightest = await steps.evaluate(element => Math.max(...[...element.querySelectorAll('*')].map(part => {
        const [r = 0, g = 0, b = 0, a = 1] = getComputedStyle(part).backgroundColor.match(/[\d.]+/g)!.map(Number)
        return a * (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255
      })))
      expect(brightest).toBeLessThan(0.35)

      await page.getByRole('button', { name: 'Open settings' }).click()
      const nurseries = page.locator('[data-section="nurseries"]')
      await nurseries.click()
      await expect(steps).toBeVisible()
      expect(await lost(page)).toEqual([])

      await setTo(page, { camera: 'granted', microphone: 'granted' })
      await page.getByRole('button', { name: 'I set both to Allow' }).click()
      await expect(box(page)).toContainText('That does no harm')
      await expect(steps).toHaveCount(0)
      await page.getByRole('button', { name: 'How to stop Safari from asking' }).click()
      await expect(steps).toBeVisible()
      expect(await lost(page)).toEqual([])
    })
  })
}

for (const width of [390, 320]) {
  test(`the phone's words for such a room fit their place, ${width} wide`, async ({ page }) => {
    await page.setViewportSize({ width, height: 664 })
    await openWatching(page, { unsure: [GREEN] })
    const tab = page.locator('.nursery-switcher__status')
    await expect(tab).toHaveText('May ask first')
    expect(await tab.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true)
    await page.getByRole('button', { name: 'More' }).click()
    await page.getByRole('button', { name: /^Rooms/ }).click()
    const label = page.getByText('On · may ask for the camera first')
    await label.scrollIntoViewIfNeeded()
    expect(await label.evaluate(element => element.getBoundingClientRect().height / parseFloat(getComputedStyle(element).lineHeight))).toBeLessThan(1.5)
    await expect(page.getByText('Until this says Ready, somebody there may first have to tap Allow.')).toBeVisible()
  })
}
