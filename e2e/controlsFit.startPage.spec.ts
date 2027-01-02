import { expect, test, type Page } from './fixtures'
import { CORNER, PARENT_CONTROLS } from './helpers'

// Nothing ends half cut off: it all fits on a computer, and where it can't, it
// says that there is more and every button can be scrolled to.

const SIZES = [
  // What a browser leaves of 1512x982, 1440x900, 1280x720 and 1366x768.
  [1512, 803, 1], [1440, 721, 1], [1280, 599, 1], [1366, 650, 1],
  [1180, 820, 1], [820, 1180, 1], [390, 844, 1], [844, 390, 1], [320, 568, 1], [568, 320, 1],
  [1512, 803, 1.5], [1512, 803, 2], [1280, 599, 1.5], [820, 1180, 2], [390, 844, 1.5], [390, 844, 2], [320, 568, 2]
] as const
const STATES = { 'before bedtime': '18:00', 'story time': '19:20', 'stay in bed': '21:57', 'almost time': '06:40', 'okay to get up': '07:20', 'off': '21:57' }

/** The controls of what is open that are cut in two, or out of sight with nothing to say so. */
const cut = (page: Page, where: string): Promise<string[]> => page.evaluate(where => {
  return [...document.querySelector(where)!.querySelectorAll('button, a, input')].flatMap(one => {
    const box = one.getBoundingClientRect()
    if (!box.height) return []
    // One as tall as half of what shows, with large letters, can't always be whole.
    const view = one.closest('.parent-scroll, .help, .first, .settings-shell__body, .settings-shell__nav')
    if (view && box.height >= view.clientHeight / 2) return []
    let [top, bottom, scrolls] = [0, innerHeight, false]
    for (let around = one.parentElement; around; around = around.parentElement) {
      const style = getComputedStyle(around)
      if (style.overflowY === 'visible') continue
      const edge = around.getBoundingClientRect()
      top = Math.max(top, edge.top)
      bottom = Math.min(bottom, edge.bottom)
      const more = style.overflowY === 'auto' && around.querySelector('[data-testid=scroll-more]')
      if (more) { scrolls = true; bottom = Math.min(bottom, more.getBoundingClientRect().top + 4) }
    }
    const name = one.getAttribute('aria-label') ?? one.textContent!.trim()
    if (box.top >= top - 1 && box.bottom <= bottom + 1) return []
    if (box.top < bottom - 1 && box.bottom > bottom + 1) return [`${name} is cut off`]
    return box.top >= bottom - 1 && !scrolls ? [`${name} is out of sight`] : []
  })
}, where)
/** And words the pictures' cards cut off. */
const lostWords = (page: Page, where: string): Promise<string[]> => page.evaluate(where =>
  [...document.querySelectorAll(`${where} [data-stage]`)].filter(one => one.lastElementChild!.getBoundingClientRect().bottom > one.getBoundingClientRect().bottom + 1).map(one => one.textContent!.trim()), where)

const check = async (page: Page, where: string, what: string, fits: boolean): Promise<void> => {
  await expect.poll(() => cut(page, where), { message: what, timeout: 10_000 }).toEqual([])
  expect(await lostWords(page, where), what).toEqual([])
  if (fits) await expect(page.getByTestId('scroll-more'), what).toHaveCount(0)
}
/** To its end, one tap on More at a time. */
const readOn = async (page: Page, where: string, what: string): Promise<void> => {
  for (let taps = 0; await page.evaluate(where => {
    const more = document.querySelector<HTMLElement>(`${where} [data-testid=scroll-more] > div`)
    more?.click()
    return !!more
  }, where); taps++) {
    expect(taps, `${what}: ends`).toBeLessThan(40)
    await expect.poll(() => cut(page, where), { message: what, timeout: 10_000 }).toEqual([])
  }
}

// Without the smooth scroll, which a next tap would only start again.
test.use({ serviceWorkers: 'block', contextOptions: { reducedMotion: 'reduce' } })
test.beforeEach(({ page }) => page.addInitScript(() => {
  // Kept on, as on a real screen: no warning that it may sleep.
  const held = () => Object.assign(new EventTarget(), { released: false, release: async () => undefined })
  Object.defineProperty(navigator, 'wakeLock', { configurable: true, value: { request: async () => held() } })
}))

/** What is open, at one size after the other. On a computer and an iPad on its side all of it fits. */
const atEverySize = async (page: Page, where: string, what: string, scrolls = true): Promise<void> => {
  for (const [width, height, letters] of SIZES) {
    const computer = letters === 1 && width > 1000
    if (!computer && !scrolls) continue
    const here = `${what}, ${width}x${height}, letters at ${letters * 100}%`
    await page.setViewportSize({ width, height })
    await page.evaluate(([where, letters]) => {
      document.documentElement.style.fontSize = `${letters * 100}%`
      for (const one of document.querySelectorAll(`${where}, ${where} *`)) one.scrollTop = 0
    }, [where, letters] as const)
    // The parent controls close by themselves once nobody uses them.
    await page.keyboard.press('Shift')
    await check(page, where, here, computer && !where.startsWith('.settings'))
    await readOn(page, where, here)
  }
}

test('the parent controls fit or say there is more, with and without the sound on', async ({ page }) => {
  test.setTimeout(180_000)
  await page.addInitScript(() => {
    localStorage.setItem('riselight-onboarded', '1')
    localStorage.setItem('riselight-lock-default-v2', '1')
    localStorage.setItem('nightlight-settings', JSON.stringify({ version: 3, settings: { ambientSound: 'white', ambientAutoStart: false } }))
  })
  for (const [state, time] of Object.entries(STATES)) {
    await page.setViewportSize({ width: 1512, height: 803 })
    await page.goto(`/?clock=${time}`)
    await expect(page.locator(CORNER)).toBeAttached()
    await page.mouse.click(700, 260)
    await expect(page.locator(PARENT_CONTROLS)).toBeVisible()
    if (state === 'off') await page.getByRole('button', { name: 'Off for now' }).click()
    // Only there until the screen is known to stay on.
    await expect(page.locator('.screen-warning')).toHaveCount(0)
    // Where it scrolls anyway, the one with the most buttons and the one most seen.
    const scrolls = ['before bedtime', 'stay in bed'].includes(state)
    await atEverySize(page, '.parent-layer', state, scrolls)
    await page.getByRole('button', { name: 'Play sound' }).click()
    await expect(page.getByLabel('Sound volume')).toBeAttached()
    await atEverySize(page, '.parent-layer', `${state}, with a sound`, scrolls)
  }
})

test('the first times, How it works and Settings fit or say there is more', async ({ page }) => {
  test.setTimeout(180_000)
  await page.goto('/?clock=14:00')
  await page.getByRole('button', { name: 'How it works' }).click()
  await atEverySize(page, '.help-scrim', 'How it works')
  await page.getByRole('button', { name: 'Got it' }).click()
  await page.getByRole('button', { name: /Set tonight/ }).click()
  await atEverySize(page, '.first', 'Tonight’s plan')
  await page.getByRole('button', { name: 'Save times' }).click()
  await page.getByRole('button', { name: 'Open settings' }).click()
  await atEverySize(page, '.settings-shell__nav', 'the list in Settings')
  await page.locator('[data-section="nurseries"]').click()
  await atEverySize(page, '.settings-shell__pane', 'Baby monitor')
})
