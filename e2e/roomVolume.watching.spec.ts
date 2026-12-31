import { expect, test, type Page } from './fixtures'
import { outOfReach } from './watching/sight'
import { BLUE, change, GREEN, openWatching } from './watching/open'

// Each room's own volume, in the line above its picture.

const LONG = ['Maximiliana-Alexandrina Montgomeryshire', 'Bartholomew Christopherson-Featherstone', 'Anneliese-Marguerite Vandersteenhoven']
const VIEWS = [{ width: 390, height: 664 }, { width: 320, height: 568 }, { width: 770, height: 340 }, { width: 568, height: 320 }]
const volume = (page: Page, name: string) => page.getByRole('button', { name: `Volume of ${name}: ` })
const choose = async (page: Page, name: string, setting: string): Promise<void> => {
  await volume(page, name).click()
  const sheet = page.getByRole('dialog', { name: `Volume of ${name}` })
  await sheet.getByRole('button', { name: setting, exact: true }).click()
  await expect(sheet.getByRole('button', { name: setting, exact: true })).toHaveAttribute('aria-pressed', 'true')
  await expect(sheet.locator('[aria-pressed=true]')).toHaveCount(1)
  await sheet.getByRole('button', { name: 'Done' }).click()
  await expect(volume(page, name)).toBeFocused()
}
const shot = async (page: Page, name: string): Promise<void> => {
  if (!process.env.SHOTS) return
  await page.waitForTimeout(700)
  await page.screenshot({ path: `${process.env.SHOTS}/volume-${name}.png` })
}

test.use({ hasTouch: true })

for (const viewport of VIEWS) for (const letters of [1, 1.4]) for (const rooms of [1, 2, 3]) {
  const names = (letters > 1 ? LONG : ['Blue room', 'Green room', 'Guest room']).slice(0, rooms)
  const what = `${viewport.width}x${viewport.height}-${rooms}${letters > 1 ? '-large' : ''}`
  test(`sits in each room's line, easy to hit and covering nothing: ${what}`, async ({ page }) => {
    await page.setViewportSize(viewport)
    await openWatching(page, { both: rooms > 1, letters, names })
    await page.clock.runFor(3_000)
    await shot(page, what)
    const shown = names.slice(0, 2)
    await expect(page.getByRole('button', { name: /^Volume of / })).toHaveCount(shown.length)
    for (const name of shown) {
      const strip = page.locator('.room-strip').filter({ hasText: name })
      const boxes = await strip.evaluate(strip => [...strip.querySelectorAll<HTMLElement>('.room-strip__title, .snapshot, .room-volume, .room-tile__pick, .room-strip__mute')]
        .map(part => ({ part: part.className, box: part.getBoundingClientRect() })).filter(({ box }) => box.width).map(({ part, box: { left, right, top, bottom } }) => ({ part, left, right, top, bottom })))
      for (const [at, one] of boxes.entries()) {
        expect(one.left, one.part).toBeGreaterThanOrEqual(-1)
        expect(one.right, one.part).toBeLessThanOrEqual(viewport.width + 1)
        for (const other of boxes.slice(at + 1)) {
          expect(Math.min(one.right, other.right) - Math.max(one.left, other.left) > 1 && Math.min(one.bottom, other.bottom) - Math.max(one.top, other.top) > 1, `${one.part} over ${other.part}`).toBe(false)
        }
      }
      const { x, y, width, height } = (await volume(page, name).boundingBox())!
      expect(width).toBeGreaterThanOrEqual(44)
      // On its side it is seen smaller than it can be hit.
      expect(height).toBeGreaterThanOrEqual(viewport.height > 500 ? 43.5 : 28)
      expect(x + width).toBeLessThanOrEqual(viewport.width + 1)
      expect(y).toBeGreaterThanOrEqual(-1)
    }
    await volume(page, names[0]!).click()
    await expect(page.getByRole('dialog').getByRole('button')).toHaveText(['Done', 'Normal', 'Loud', /^Louder/, 'Max'])
    expect(await outOfReach(page, '[role=dialog]')).toEqual([])
    await shot(page, `${what}-open`)
  })
}

test('is each room\'s own, in both views, and kept by the room, not its name', async ({ page }) => {
  await page.setViewportSize(VIEWS[0]!)
  await openWatching(page, { both: true })
  await page.evaluate(() => localStorage.setItem('riselight-monitor-listen-boost', 'loud'))
  await page.reload()
  await page.clock.runFor(3_000)
  await expect(volume(page, 'Blue room')).toHaveText(/Loud$/)
  await expect(volume(page, 'Green room')).toHaveText(/Loud$/)

  await choose(page, 'Green room', 'Max')
  await expect(volume(page, 'Green room')).toHaveText(/Max$/)
  await expect(volume(page, 'Blue room')).toHaveText(/Loud$/)
  await choose(page, 'Blue room', 'Normal')
  await expect(volume(page, 'Green room')).toHaveText(/Max$/)
  // Neither is muted by it, and the picture stays as it was.
  await expect(page.getByRole('button', { name: /^Mute / })).toHaveCount(2)
  await expect(page.locator('.room-tile--large')).toHaveCount(0)
  await shot(page, 'two-rooms-differ')

  // One room at a time, after a reload, and with another name.
  await page.addInitScript(id => { for (const room of (window as unknown as { family: { id: string; displayName: string }[] }).family) if (room.id === id) room.displayName = 'Nursery' }, GREEN)
  await page.reload()
  await page.clock.runFor(3_000)
  await expect(volume(page, 'Blue room')).toHaveText(/Normal$/)
  await page.getByRole('button', { name: 'Blue room', exact: true }).click()
  await page.clock.runFor(3_000)
  await expect(page.getByRole('button', { name: /^Volume of / })).toHaveCount(1)
  await expect(volume(page, 'Blue room')).toHaveText(/Normal$/)
  await shot(page, 'one-room')
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('riselight-monitor-room-boosts')!))).toEqual({ [BLUE]: 'normal', [GREEN]: 'max' })
})

test('stays while the sound is lost, and goes with a room that is removed', async ({ page }) => {
  await page.setViewportSize(VIEWS[0]!)
  await openWatching(page, { both: true })
  await change(page, BLUE, { state: 'reconnecting', arriving: false })
  await page.clock.runFor(35_000)
  await expect(page.getByText('No sound from Blue room since').first()).toBeInViewport({ ratio: 1 })
  await expect(volume(page, 'Blue room')).toBeVisible()
  await change(page, BLUE, { gone: true })
  await expect(volume(page, 'Blue room')).toHaveCount(0)
  await expect(volume(page, 'Green room')).toBeVisible()
})

test('is no longer under •••, where one was for every room', async ({ page }) => {
  await openWatching(page)
  await page.getByRole('button', { name: 'More' }).click()
  await expect(page.getByRole('dialog').getByText('Volume')).toHaveCount(0)
})
