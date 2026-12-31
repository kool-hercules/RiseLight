import { expect, test, type Page } from './fixtures'
import { BLUE, change, GREEN, openWatching, type Scene } from './watching/open'

// One control for the sound: Start listening while the browser holds it back,
// then a quiet Listening, and in each room only a mute switch.

const LONG = ['Maximiliana-Alexandrina Montgomeryshire', 'Bartholomew Christopherson-Featherstone', 'Anneliese-Marguerite Vandersteenhoven']
const VIEWS = [{ width: 390, height: 664 }, { width: 320, height: 568 }, { width: 568, height: 320 }]
const blocked = { [BLUE]: { blocked: true }, [GREEN]: { blocked: true } }
const line = (page: Page) => page.getByTestId('listening')
const start = (page: Page) => page.getByTestId('tap-to-listen')
const inside = async (page: Page, what: ReturnType<typeof line>): Promise<void> => {
  const box = (await what.boundingBox())!, view = page.viewportSize()!
  expect(box.x).toBeGreaterThanOrEqual(-1)
  expect(box.y).toBeGreaterThanOrEqual(-1)
  expect(box.x + box.width).toBeLessThanOrEqual(view.width + 1)
  expect(box.y + box.height).toBeLessThanOrEqual(view.height + 1)
}
const heights = (page: Page) => page.getByTestId('level').locator('i').evaluateAll(bars => bars.map(bar => (bar as HTMLElement).style.transform).join())
const shot = async (page: Page, name: string): Promise<void> => {
  if (!process.env.SHOTS) return
  await page.waitForTimeout(700)
  await page.screenshot({ path: `${process.env.SHOTS}/control-${name}.png` })
}

test.use({ hasTouch: true })

for (const viewport of VIEWS) for (const letters of [1, 1.4]) for (const rooms of [1, 2, 3]) {
  const both = rooms > 1
  const names = (letters > 1 ? LONG : ['Blue room', 'Green room', 'Guest room']).slice(0, rooms)
  const what = `${viewport.width}x${viewport.height}-${rooms}${letters > 1 ? '-large' : ''}`
  test(`goes from Start listening to Listening, one room muted, and sound lost: ${what}`, async ({ page }) => {
    await page.setViewportSize(viewport)
    const scene: Scene = { both, letters, names, ring: 'on', facts: blocked }
    await openWatching(page, scene)
    await expect(start(page)).toHaveCount(1)
    await expect(start(page)).toContainText('Start listening')
    await inside(page, start(page))
    await expect(line(page)).toHaveCount(0)
    await expect(page.getByRole('button', { name: /mute/i })).toHaveCount(0)
    await shot(page, `${what}-blocked`)

    await start(page).click()
    await page.clock.runFor(4_000)
    await expect(start(page)).toHaveCount(0)
    await expect(line(page)).toHaveText(both ? 'Listening to both rooms' : 'Listening')
    await inside(page, line(page))
    const before = await heights(page)
    await expect.poll(async () => { await page.clock.runFor(300); return heights(page) }).not.toBe(before)
    await shot(page, `${what}-listening`)

    await page.getByRole('button', { name: `Mute ${names[0]}`, exact: true }).click()
    const muted = page.getByRole('button', { name: `Muted. Unmute ${names[0]}` })
    await expect(muted).toHaveText('Muted')
    await inside(page, muted)
    await expect(line(page)).toContainText(both ? `Listening to ${names[1]} only` : 'Muted. You hear nothing.')
    await shot(page, `${what}-muted`)
    await muted.click()

    for (const id of both ? [BLUE, GREEN] : [BLUE]) await change(page, id, { state: 'reconnecting', arriving: false })
    await page.clock.runFor(1_000)
    await expect(line(page)).toHaveCount(0)
    await page.clock.runFor(34_000)
    await expect(page.getByText(`No sound from ${names[0]} since`).first()).toBeInViewport({ ratio: 1 })
    await expect(line(page)).toHaveCount(0)
    await shot(page, `${what}-lost`)
  })
}

for (const both of [false, true]) {
  test(`the first touch only starts the sound: it mutes, opens and zooms nothing, ${both ? 'both rooms' : 'one room'}`, async ({ page }) => {
    await page.setViewportSize(VIEWS[0]!)
    for (const spot of ['More', 'picture', 'ring'] as const) {
      await openWatching(page, { both, facts: blocked })
      const target = spot === 'More' ? page.getByRole('button', { name: 'More' }) : spot === 'ring' ? page.getByTestId('ring-line') : page.locator('video').first()
      const { x, y, width, height } = (await target.boundingBox())!
      await page.touchscreen.tap(x + width / 2, y + height / 2)
      await expect(start(page)).toHaveCount(0)
      await page.clock.runFor(4_000)
      await expect(line(page)).toBeVisible()
      await expect(page.getByRole('dialog')).toHaveCount(0)
      if (both) await expect(page.locator('.room-tile--large')).toHaveCount(0)
      // The next one is a touch like any other.
      if (spot !== 'picture') {
        await target.tap()
        await expect(page.getByRole('dialog')).toBeVisible()
      }
    }
  })
}

test('says what took the sound in the dark, and keeps the switch, but not Listening', async ({ page }) => {
  await page.setViewportSize(VIEWS[0]!)
  await openWatching(page, { both: true, ring: 'on' })
  await page.clock.runFor(4_000)
  await page.getByRole('button', { name: 'More' }).click()
  await page.getByRole('button', { name: 'Dim the screen for the night' }).click()
  await page.clock.runFor(2_000)
  for (const id of [BLUE, GREEN]) await change(page, id, { blocked: true, hold: { taken: true, again: false, tap: false } })
  await page.clock.runFor(1_500)
  await expect(page.getByTestId('sound-taken')).toBeInViewport({ ratio: 1 })
  await expect(page.getByText(/listening/i).filter({ visible: true })).toHaveCount(0)
  await expect(page.getByTestId('first-touch')).toHaveCount(0)
})

for (const both of [false, true]) {
  test(`takes no touch away once sound plays, also while the alarm still needs a tap, ${both ? 'both rooms' : 'one room'}`, async ({ page }) => {
    await page.setViewportSize(VIEWS[0]!)
    await openWatching(page, { both, ring: 'on' })
    // The alarm waits for a tap: nothing is said to be heard yet, and nothing takes that tap away.
    await expect(start(page)).toContainText(both ? 'Tap to turn it on' : 'Start listening')
    await expect(line(page)).toHaveCount(0)
    await expect(page.getByTestId('first-touch')).toHaveCount(0)
    await start(page).tap()
    await page.clock.runFor(4_000)
    await expect(line(page)).toBeVisible()
    await page.getByRole('button', { name: 'Mute Blue room', exact: true }).tap()
    await expect(page.getByRole('button', { name: 'Muted. Unmute Blue room' })).toBeVisible()
    await page.getByRole('button', { name: 'Muted. Unmute Blue room' }).tap()
    // Held back again later, nothing lies over the page: a ring must be stopped with one touch.
    await change(page, BLUE, { blocked: true })
    await page.clock.runFor(1_000)
    await expect(start(page)).toBeVisible()
    await expect(page.getByTestId('first-touch')).toHaveCount(0)
  })
}

for (const both of [false, true]) test(`a mouse let go over the button doesn’t swallow the next click, ${both ? 'both rooms' : 'one room'}`, async ({ page }) => {
  await page.setViewportSize(VIEWS[0]!)
  await openWatching(page, { both, facts: blocked })
  const middle = async (what: ReturnType<typeof line>) => { const { x, y, width, height } = (await what.boundingBox())!; return [x + width / 2, y + height / 2] as const }
  await page.mouse.move(...await middle(page.locator('video').first()))
  await page.mouse.down()
  await page.mouse.move(...await middle(start(page)))
  await page.mouse.up()
  await page.clock.runFor(4_000)
  await expect(start(page)).toHaveCount(0)
  await expect(page.getByTestId('first-touch')).toHaveCount(0)
  await page.mouse.click(...await middle(page.getByRole('button', { name: 'Mute Blue room', exact: true })))
  await expect(page.getByRole('button', { name: 'Muted. Unmute Blue room' })).toBeVisible()
})

for (const viewport of [VIEWS[1]!, VIEWS[2]!]) for (const letters of [1, 1.4]) for (const rooms of [2, 3]) {
  test(`marks a muted room on its tab without making it wider, ${viewport.width}x${viewport.height}, ${rooms} rooms${letters > 1 ? ', larger letters' : ''}`, async ({ page }) => {
    await page.setViewportSize(viewport)
    const names = ['Blue room', 'Green room', 'Guest room'].slice(0, rooms)
    await openWatching(page, { both: true, letters, names, ring: 'off' })
    await page.getByTestId('room-name').first().click()
    await page.clock.runFor(2_000)
    const tabs = page.locator('.nursery-switcher__room')
    const widths = () => tabs.evaluateAll(all => all.map(tab => Math.round(tab.getBoundingClientRect().width)))
    const before = await widths()
    await page.getByRole('button', { name: 'Mute Blue room', exact: true }).click()
    const sign = tabs.first().getByRole('img', { name: 'Muted' })
    await expect(sign).toBeVisible()
    await expect(page.getByTestId('tab-muted')).toHaveCount(1)
    expect(await widths()).toEqual(before)
    // Beside the name, not over it.
    expect(await tabs.first().evaluate(tab => {
      const words = document.createRange()
      words.selectNodeContents(tab.querySelector('.nursery-switcher__name')!)
      const [text, mark] = [words.getBoundingClientRect(), tab.querySelector('svg')!.getBoundingClientRect()]
      const name = tab.querySelector('.nursery-switcher__name')!.getBoundingClientRect()
      return Math.min(text.right, name.right) > mark.left + 1 && text.top + (text.height * .2) < mark.bottom - 1
    })).toBe(false)
    await shot(page, `tab-${viewport.width}-${rooms}${letters > 1 ? '-large' : ''}`)
  })
}
