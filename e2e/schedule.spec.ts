import { mkdirSync } from 'node:fs'
import { expect, test, type Page } from './fixtures'
import { CORNER, PARENT_CONTROLS } from './helpers'

// Settings > Light & schedule, on Friday 1 January 2027 at 9 PM.
const URL = '/?clock=2027-01-01T21:00'
// SHOTS=<folder> also saves pictures of the screen.
const SHOTS = process.env.SHOTS

const seed = async (page: Page): Promise<void> => {
  await page.addInitScript(() => {
    if (localStorage.getItem('riselight-onboarded')) return
    localStorage.setItem('riselight-onboarded', '1')
    localStorage.setItem('riselight-lock-default-v2', '1')
    localStorage.setItem('nightlight-settings', JSON.stringify({ version: 3, settings: {} }))
  })
}
const open = async (page: Page, width: number, height: number): Promise<void> => {
  await page.setViewportSize({ width, height })
  await seed(page)
  await page.goto(URL)
  await expect(page.locator(CORNER)).toBeAttached()
  await page.mouse.click(width / 2, height / 2)
  await page.locator(PARENT_CONTROLS).getByRole('button', { name: 'Change times' }).click()
  await expect(dialog(page).locator('button[data-stage]')).toHaveCount(4)
}
const dialog = (page: Page) => page.getByRole('dialog', { name: 'Settings' })
const card = (page: Page, stage: string) => dialog(page).locator(`button[data-stage="${stage}"]`)
const button = (page: Page, name: string) => dialog(page).getByRole('button', { name, exact: true })
const stored = (page: Page) => page.evaluate(() => localStorage.getItem('nightlight-settings'))
const saved = async (page: Page) => JSON.parse((await stored(page))!).settings
const shot = async (page: Page, name: string): Promise<void> => {
  // Chromium only: WebKit's screenshot adds a style the security policy refuses.
  if (!SHOTS || page.context().browser()!.browserType().name() !== 'chromium') return
  mkdirSync(SHOTS, { recursive: true })
  await page.evaluate(() => Promise.all([...document.images].map(image => image.decode().catch(() => {}))))
  await page.screenshot({ path: `${SHOTS}/${name}.png` })
}
const fitsBody = async (page: Page): Promise<void> => {
  const body = dialog(page).locator('.settings-shell__body')
  const size = await body.evaluate(element => [element.scrollHeight, element.clientHeight])
  expect(size[0], 'the main part scrolls').toBeLessThanOrEqual(size[1])
}
/** Nothing sideways, and every control can be brought into view, clear of the buttons below. */
const reachable = async (page: Page): Promise<void> => {
  const sideways = await dialog(page).locator('.settings-shell__body').evaluate(element => {
    const right = element.getBoundingClientRect().left + element.clientWidth
    // Named, as fonts differ from one machine to the next.
    const wide = [...element.querySelectorAll('*')].filter(child => child.getBoundingClientRect().right > right + 0.5)
    return element.scrollWidth <= element.clientWidth ? '' : `${element.scrollWidth - element.clientWidth}px: ${wide.map(child => `${child.tagName}.${child.getAttribute('class')} "${child.textContent?.trim().slice(0, 30)}"`).join('; ')}`
  })
  expect(sideways, 'sideways scrolling').toBe('')
  for (const control of await dialog(page).locator('.settings-shell__pane').locator('button:visible, input:visible').all()) {
    // Scrolled to as a hand would: to the middle, or as far as there is to go.
    await control.evaluate(element => element.scrollIntoView({ block: 'center' }))
    // All of it in view, and a tap on it its own: not under "More" or the buttons below.
    await expect.poll(() => control.evaluate(element => {
      const own = element.getBoundingClientRect()
      const clear = [own.top + 4, own.top + own.height / 2, own.bottom - 4].every(y => {
        const hit = document.elementFromPoint(own.x + own.width / 2, y)
        return hit !== null && (element.contains(hit) || (element.closest('label')?.contains(hit) ?? false))
      })
      return clear && own.top >= -1 && own.bottom <= innerHeight + 1 ? '' : `${element.getAttribute('aria-label') ?? element.textContent?.trim().slice(0, 30)}: ${Math.round(own.top)} to ${Math.round(own.bottom)}`
    })).toBe('')
    const box = (await control.boundingBox())!
    expect(box.x).toBeGreaterThanOrEqual(0)
    expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize()!.width + 1)
  }
}
const weekend = async (page: Page): Promise<void> => {
  await button(page, 'Weekdays & weekends').or(dialog(page).getByRole('radio', { name: 'Weekdays & weekends' })).click()
  await card(page, 'awake').click()
  await dialog(page).getByLabel('Start time').fill('07:30')
}
const pictures = async (page: Page, shape = 0.86): Promise<void> => {
  for (const stage of ['bedtime', 'night', 'wake', 'awake']) {
    const own = (await card(page, stage).boundingBox())!
    const art = (await card(page, stage).locator('img').boundingBox())!
    expect(art.width, 'the picture fills its card').toBeGreaterThanOrEqual(own.width - 2.5)
    // Of the painting's height, the part from the window to the bed and the bunny's feet.
    expect(art.height / art.width).toBeGreaterThanOrEqual(shape)
  }
}

test('on a laptop the night fits, also with the weekend editor open', async ({ page }) => {
  await open(page, 1512, 803)
  await fitsBody(page)
  await pictures(page)
  await expect(dialog(page).getByText(/when you save|Unsaved changes/)).toHaveCount(0)
  await expect(card(page, 'night')).toHaveAttribute('aria-current', 'step')
  await shot(page, 'laptop')
  await weekend(page)
  await fitsBody(page)
  await pictures(page)
  await expect(dialog(page).getByText('Unsaved changes · Weekend times')).toBeVisible()
  await shot(page, 'weekend')
})

// The top row: the switch and the patterns, where they are.
const topRow = (page: Page) => dialog(page).locator('.schedule__bar').evaluate(element => [...element.querySelectorAll('input, button')].map(control => {
  const box = control.getBoundingClientRect()
  return [Math.round(box.x), Math.round(box.y)]
}))

test('on a laptop the patterns stay put, and a custom night fits with any editor open', async ({ page }) => {
  await open(page, 1512, 803)
  await dialog(page).getByRole('radio', { name: 'Custom' }).click()
  const closed = await topRow(page)
  await shot(page, 'laptop-custom')
  for (const stage of ['bedtime', 'night', 'wake', 'awake']) {
    await card(page, stage).click()
    await fitsBody(page)
    await pictures(page)
    expect(await topRow(page)).toEqual(closed)
  }
  // The ring of the time box stays clear of its label.
  const label = (await dialog(page).locator('.night__label', { hasText: 'Start time' }).boundingBox())!
  const input = (await dialog(page).getByLabel('Start time').boundingBox())!
  expect(input.y - (label.y + label.height)).toBeGreaterThanOrEqual(5)
})

test('on an iPad held upright the whole page is in view', async ({ page }) => {
  await open(page, 820, 1180)
  await fitsBody(page)
  await expect(dialog(page).getByTestId('appearance-link')).toBeInViewport({ ratio: 1 })
})

for (const [width, height] of [[390, 844], [320, 568], [844, 390], [768, 1024], [820, 1180], [1024, 768], [1180, 820], [1280, 599], [1512, 803]]) {
  test(`at ${width} by ${height} every control can be reached, also with text twice as large`, async ({ page }) => {
    // Every control at several sizes: a slow machine needs the time.
    test.setTimeout(150_000)
    await open(page, width, height)
    if (width === 390) {
      await fitsBody(page)
      await shot(page, 'phone')
      await card(page, 'night').click()
      await shot(page, 'phone-editor')
      await card(page, 'night').click()
    }
    if (width === 820) { await pictures(page, 0.83); await shot(page, 'ipad') }
    if (width === 1180) { await pictures(page); await shot(page, 'ipad-landscape') }
    if (width === 844) await shot(page, 'phone-landscape')
    await weekend(page)
    await reachable(page)
    await page.evaluate(() => { document.documentElement.style.fontSize = '200%' })
    await reachable(page)
    for (const stage of ['bedtime', 'night', 'wake']) {
      await card(page, stage).click()
      await reachable(page)
    }
    await dialog(page).getByRole('radio', { name: 'Custom' }).click()
    await reachable(page)
    await button(page, 'Save changes').scrollIntoViewIfNeeded()
    await expect(button(page, 'Save changes')).toBeInViewport({ ratio: 0.9 })
    if (width === 390) await shot(page, 'phone-text-200')
  })
}

for (const [width, height] of [[1280, 599], [1512, 803]]) {
  test(`at ${width} by ${height} very large text leaves the Tonight line room to read`, async ({ page }) => {
    await open(page, width, height)
    for (const pattern of ['Same every day', 'Custom']) {
      await dialog(page).getByRole('radio', { name: pattern }).click()
      for (const size of ['175%', '200%']) {
        await page.evaluate(value => { document.documentElement.style.fontSize = value }, size)
        const line = (await dialog(page).locator('.schedule__impact').boundingBox())!
        expect(line.width, `${pattern} at ${size}`).toBeGreaterThanOrEqual(240)
        expect((await dialog(page).getByTestId('appearance-link').boundingBox())!.height).toBeLessThan(height / 2)
      }
    }
  })
}

test('with text twice as large on the smallest phone, the title and Close are whole', async ({ page }) => {
  await open(page, 320, 568)
  await page.evaluate(() => { document.documentElement.style.fontSize = '200%' })
  await dialog(page).getByTestId('appearance-link').click()
  const header = dialog(page).locator('.settings-shell__pane-header')
  await expect(header.getByRole('heading')).toBeVisible()
  expect(await header.evaluate(element => element.scrollHeight - element.clientHeight)).toBeLessThanOrEqual(0)
  await expect(header.getByRole('button', { name: 'Close settings' })).toBeInViewport({ ratio: 1 })
  const close = (await header.getByRole('button', { name: 'Close settings' }).boundingBox())!
  const own = (await header.boundingBox())!
  expect(close.y + close.height).toBeLessThanOrEqual(own.y + own.height + 0.5)
})

test('what Tab reaches is shown whole, clear of More and the header', async ({ page }) => {
  await open(page, 390, 844)
  // Custom puts the Almost time length at the lower edge, under More.
  await dialog(page).getByRole('radio', { name: 'Custom' }).click()
  await card(page, 'wake').focus()
  await page.keyboard.press('Enter')
  for (const key of ['Tab', 'Shift+Tab']) {
    for (let presses = 0; presses < 25; presses++) {
      await page.keyboard.press(key)
      await expect.poll(() => page.evaluate(() => {
        const element = document.activeElement!
        if (!element.closest('.settings-shell__body')) return ''
        const own = (element.closest('label') ?? element).getBoundingClientRect()
        const clear = [own.top + 2, own.bottom - 2].every(y => {
          const hit = document.elementFromPoint(own.x + own.width / 2, y)
          return hit !== null && (element.contains(hit) || (element.closest('label')?.contains(hit) ?? false))
        })
        return clear ? '' : `${element.getAttribute('aria-label') ?? element.textContent?.trim().slice(0, 30)}: ${Math.round(own.top)} to ${Math.round(own.bottom)}`
      }), key).toBe('')
    }
  }
})

test('opening, closing and reloading change nothing, and unsaved changes are simply gone', async ({ page }) => {
  await open(page, 390, 844)
  // A load writes the settings out in full, as it always has.
  await expect.poll(() => stored(page)).toContain('schedule')
  const before = await stored(page)
  await button(page, 'Done').click()
  await expect(dialog(page)).toHaveCount(0)
  expect(await stored(page)).toBe(before)
  await expect(page.locator(PARENT_CONTROLS).getByRole('button', { name: 'Change times' })).toBeFocused()
  await page.locator(PARENT_CONTROLS).getByRole('button', { name: 'Change times' }).click()
  await card(page, 'night').click()
  await dialog(page).getByLabel('Bedtime', { exact: true }).fill('22:00')
  await expect(card(page, 'bedtime')).toContainText('9:40')
  await page.reload()
  expect(await stored(page)).toBe(before)
  expect(await page.evaluate(() => localStorage.getItem('riselight-override'))).toBeNull()
})

test('a whole visit by keyboard: edit, cancel, save, undo, pattern, copy, appearance, preview, exit', async ({ page }) => {
  await open(page, 1512, 803)
  const press = async (locator: ReturnType<typeof card>, key = 'Enter') => { await locator.focus(); await page.keyboard.press(key) }

  await press(card(page, 'night'))
  await expect(dialog(page).getByRole('heading', { name: 'Stay in bed' })).toBeFocused()
  await dialog(page).getByLabel('Bedtime', { exact: true }).fill('20:00')
  await page.keyboard.press('Escape')
  await expect(card(page, 'night')).toBeFocused()
  await press(button(page, 'Cancel'))
  await expect(card(page, 'night')).toContainText('7:30')

  await press(card(page, 'wake'))
  await dialog(page).getByRole('slider', { name: 'Almost time length in minutes' }).focus()
  await page.keyboard.press('ArrowLeft')
  await expect(card(page, 'wake')).toContainText('29 min')
  await press(button(page, 'Save changes'))
  await expect(dialog(page).getByText(/^Saved\./)).toBeFocused()
  expect((await saved(page)).wakeDuration).toBe(29)
  await press(button(page, 'Undo'))
  await expect(dialog(page).getByText('Change undone.')).toBeFocused()
  await expect.poll(async () => (await saved(page)).wakeDuration).toBe(30)

  await dialog(page).getByRole('radio', { name: 'Same every day' }).focus()
  await page.keyboard.press('End')
  await expect(dialog(page).getByRole('radio', { name: 'Custom' })).toBeFocused()
  await dialog(page).getByRole('tab', { name: 'Friday night' }).focus()
  await page.keyboard.press('Home')
  await expect(dialog(page).getByRole('tab', { name: 'Monday night' })).toHaveAttribute('aria-selected', 'true')
  await card(page, 'night').click()
  await dialog(page).getByLabel('Bedtime', { exact: true }).fill('18:45')
  await press(button(page, 'Copy this night…'))
  await dialog(page).getByRole('checkbox', { name: 'Tuesday night' }).focus()
  await page.keyboard.press('Space')
  await press(button(page, 'Copy to selected nights'))
  await expect(dialog(page).getByText('Copied to Tuesday night. Save to apply.')).toBeVisible()

  // Escape: the editor, then the question, which Escape leaves.
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  const ask = page.getByRole('alertdialog', { name: 'Save your changes?' })
  await expect(ask.getByRole('button', { name: 'Keep editing' })).toBeFocused()
  for (let tabs = 0; tabs < 5; tabs++) {
    await page.keyboard.press('Tab')
    expect(await page.evaluate(() => Boolean(document.activeElement?.closest('[role="alertdialog"]')))).toBe(true)
  }
  await page.keyboard.press('Escape')
  await expect(ask).toHaveCount(0)
  await press(button(page, 'Save changes'))
  await expect.poll(async () => (await saved(page)).schedule.map((day: { bedtime: string }) => day.bedtime))
    .toEqual(['19:30', '18:45', '18:45', '19:30', '19:30', '19:30', '19:30'])

  await press(dialog(page).getByTestId('appearance-link'))
  await expect(dialog(page).getByRole('heading', { name: 'Picture, colors & brightness' })).toBeFocused()
  await expect(dialog(page).getByRole('tab', { name: 'Stay in bed' })).toHaveAttribute('aria-selected', 'true')
  await dialog(page).getByRole('slider', { name: 'Stay in bed brightness' }).focus()
  await page.keyboard.press('ArrowRight')
  await expect.poll(async () => (await saved(page)).brightness.night).toBe(25)
  await press(button(page, 'Undo appearance change'))
  await expect.poll(async () => (await saved(page)).brightness.night).toBe(20)
  await press(button(page, 'Preview'))
  await expect(page.getByRole('button', { name: 'Adjust settings' })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(button(page, 'Preview')).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(dialog(page).getByTestId('appearance-link')).toBeFocused()

  // Tab stays inside.
  for (let tabs = 0; tabs < 30; tabs++) {
    await page.keyboard.press('Tab')
    expect(await page.evaluate(() => Boolean(document.activeElement?.closest('[role="dialog"]')))).toBe(true)
  }
  await page.keyboard.press('Escape')
  await expect(dialog(page)).toHaveCount(0)
})

// Taken with made-up times.
const bedtime = async (page: Page, time: string): Promise<void> => {
  await card(page, 'night').click()
  await dialog(page).getByLabel('Bedtime', { exact: true }).fill(time)
}
const footer = (page: Page) => dialog(page).locator('.settings-shell__footer')

test('says what saving did: automatic off, and a length change that turns the light off', async ({ page }) => {
  await open(page, 390, 844)
  await bedtime(page, '23:00')
  await card(page, 'awake').click()
  await dialog(page).getByRole('radio', { name: '2 hours' }).check()
  await expect(dialog(page).locator('.schedule__impact')).toContainText('The light will turn off now.')
  await dialog(page).locator('.schedule__impact').scrollIntoViewIfNeeded()
  await shot(page, 'note-light-off')
  await button(page, 'Save changes').click()
  await page.waitForTimeout(600)
  await dialog(page).getByRole('switch').click()
  await button(page, 'Save changes').click()
  await expect(footer(page)).toContainText('Saved. Automatic nights are off.')
  await shot(page, 'note-auto-off')
})

test('a double tap on Save leaves Settings open, and dropped changes are said in the parent controls', async ({ page }) => {
  await page.clock.install({ time: new Date(2027, 0, 1, 21) })
  await open(page, 390, 844)
  await bedtime(page, '20:15')
  await button(page, 'Save changes').dblclick()
  await expect(footer(page)).toContainText('Saved.')
  await expect(dialog(page)).toBeVisible()

  await dialog(page).getByLabel('Bedtime', { exact: true }).fill('20:30')
  await page.clock.runFor(61_000)
  await expect(dialog(page)).toHaveCount(0)
  await expect(page.getByText('Your changes weren’t saved.')).toHaveCount(0)
  await page.mouse.click(195, 400)
  await expect(page.locator(PARENT_CONTROLS).getByText('Your changes weren’t saved.')).toBeVisible()
  await page.waitForTimeout(1500)
  await shot(page, 'note-dropped')
  expect((await saved(page)).schedule[1].bedtime).toBe('20:15')
})

test('browser Back drops changes and says so', async ({ page }) => {
  await page.goto('/icon.svg')
  await open(page, 390, 844)
  await bedtime(page, '20:15')
  await page.goBack()
  await page.goto(URL)
  await expect(page.locator(CORNER)).toBeAttached()
  await expect(page.getByText('Your changes weren’t saved.')).toHaveCount(0)
  await page.mouse.click(195, 400)
  await expect(page.locator(PARENT_CONTROLS).getByText('Your changes weren’t saved.')).toBeVisible()
})

test('names why Save is off: a hidden value, and a change from another tab', async ({ page, context }) => {
  await open(page, 390, 844)
  await bedtime(page, '14:00')
  await card(page, 'awake').click()
  await expect(footer(page)).toContainText('Check Bedtime to save.')
  await expect(card(page, 'night')).toContainText('Check this time')
  await card(page, 'night').scrollIntoViewIfNeeded()
  await shot(page, 'note-check-field')

  await dialog(page).getByLabel('Start time').fill('07:15')
  await card(page, 'night').click()
  await dialog(page).getByLabel('Bedtime', { exact: true }).fill('20:45')
  const other = await context.newPage()
  await open(other, 390, 844)
  await bedtime(other, '19:00')
  await button(other, 'Save changes').click()
  await expect(footer(page)).toContainText('Times changed in another tab. Choose which to keep.')
  await expect(button(page, 'Keep my changes')).toBeInViewport({ ratio: 1 })
  await shot(page, 'note-other-tab')
})

test('the first visit says why Save times is off', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/?clock=2027-01-01T14:00')
  await page.getByRole('button', { name: /Set tonight/ }).click()
  await page.locator('button[data-stage="night"]').click()
  await page.getByLabel('Bedtime', { exact: true }).fill('14:00')
  await page.locator('button[data-stage="awake"]').click()
  await expect(page.getByText('Check Bedtime to save.')).toBeVisible()
  await page.getByRole('button', { name: 'Save times' }).scrollIntoViewIfNeeded()
  await shot(page, 'note-first-visit')
})

for (const [width, height] of [[320, 568], [390, 844], [820, 1180], [1512, 803]]) {
  test(`at ${width} by ${height} an opened picture brings its field into view`, async ({ page }) => {
    await open(page, width, height)
    for (const stage of ['bedtime', 'night', 'wake', 'awake']) {
      await card(page, stage).click()
      for (const input of await dialog(page).locator('.night__editor input').all()) await expect(input).toBeInViewport({ ratio: 0.9 })
    }
  })
}
