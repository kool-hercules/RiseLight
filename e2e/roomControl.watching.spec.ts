import { expect, test, type Page } from './fixtures'
import { BLUE, change, openWatching, type Scene } from './watching/open'
import { outOfReach } from './watching/sight'

// The light, the sound and the camera of a room, changed from the phone that watches it, on the real
// watching page. The iPad's rules are the real ones, its light, sound and cameras are made up
// (watching/viewer.ts). With SHOTS=<folder>, it saves pictures there.

const PHONES = [{ width: 390, height: 664 }, { width: 320, height: 568 }, { width: 770, height: 340 }, { width: 568, height: 320 }]
const SHOTS = process.env.SHOTS
const shot = async (page: Page, name: string): Promise<void> => { if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png` }) }

const controls = (page: Page, name = 'Blue room') => page.getByRole('region', { name: `Controls for ${name}` })
const opener = (page: Page, name = 'Blue room', part = 'Light') => controls(page, name).getByRole('button', { name: `${part} in ${name}` })
const now = (page: Page, name = 'Blue room', part = 'light') => controls(page, name).getByTestId(`${part}-now`)
const words = (page: Page, name = 'Blue room') => controls(page, name).getByRole('status')
const start = (page: Page, scene: Scene = {}): Promise<void> => openWatching(page, { names: ['Blue room'], canControl: true, ...scene })
/** Pictures and warnings that the light's bar lies on. The page scrolls under the notices at its foot, never over them. */
const onTop = (page: Page): Promise<string[]> => page.evaluate(() => [...document.querySelectorAll('.room-picture, .room-strip, .watch-notices > p, [data-testid=room-alert], .room-alarm')].flatMap(element => {
  const { left, right, top, bottom } = element.getBoundingClientRect()
  return [.05, .5, .95].some(part => document.elementFromPoint((left + right) / 2, top + (bottom - top) * part)?.closest('.room-control')) ? [element.className] : []
}))

test.use({ hasTouch: true })

test('shows how the light is, and a change only once the iPad made it', async ({ page }) => {
  await page.setViewportSize(PHONES[0]!)
  await start(page)
  await expect(now(page)).toHaveText('35%')
  await expect(opener(page)).toHaveAccessibleName('Light in Blue room: On, 35%')
  await opener(page).click()
  await change(page, BLUE, { control: 'slow' })
  await controls(page).getByRole('button', { name: 'Brighter' }).click()
  await expect(words(page)).toHaveText('Changing to 40%…')
  await expect(now(page)).toHaveText('35%')
  await change(page, BLUE, { control: 'answers' })
  await page.clock.runFor(500)
  await expect(now(page)).toHaveText('40%')
  await controls(page).getByRole('button', { name: 'Red', exact: true }).click()
  await page.clock.runFor(500)
  await expect(controls(page).getByRole('button', { name: 'Red', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await controls(page).getByRole('switch').click()
  await page.clock.runFor(500)
  await expect(now(page)).toHaveText('Off')
  await expect(controls(page).getByRole('switch')).toHaveAttribute('aria-checked', 'false')
  await expect(controls(page).getByRole('button', { name: 'Brighter' })).toHaveCount(0)
})

test('starts, stops and changes the sound, and says when the iPad needs a tap', async ({ page }) => {
  await page.setViewportSize(PHONES[0]!)
  await start(page)
  await expect(now(page, 'Blue room', 'sound')).toHaveText('Rain')
  await opener(page, 'Blue room', 'Sound').click()
  await expect(words(page)).toHaveText('Stops by itself at 7:00 AM.')
  await controls(page).getByRole('button', { name: 'Louder' }).click()
  await page.clock.runFor(500)
  await expect(controls(page).getByRole('group', { name: 'Volume in the room' })).toContainText('55%')
  await controls(page).getByRole('button', { name: 'Ocean' }).click()
  await page.clock.runFor(500)
  await expect(now(page, 'Blue room', 'sound')).toHaveText('Ocean')
  await controls(page).getByRole('button', { name: 'Stop' }).click()
  await page.clock.runFor(500)
  await expect(now(page, 'Blue room', 'sound')).toHaveText('Off')
  await expect(words(page)).toHaveText('Rain starts by itself at 7:00 PM.')
  await change(page, BLUE, { needsTap: true })
  await controls(page).getByRole('button', { name: 'Play rain' }).click()
  await page.clock.runFor(500)
  await expect(now(page, 'Blue room', 'sound')).toHaveText('Off')
  await expect(words(page)).toHaveText('Not playing: the iPad needs one tap on its screen first.')
  await shot(page, 'sound-needs-tap')
})

test('changes the camera, and says when the other one gives no picture', async ({ page }) => {
  await page.setViewportSize(PHONES[1]!)
  await start(page)
  await expect(now(page, 'Blue room', 'camera')).toHaveText('Front')
  await opener(page, 'Blue room', 'Camera').click()
  await expect(words(page)).toHaveText('The picture stops for a moment. You still hear the room.')
  await shot(page, 'camera-320')
  await change(page, BLUE, { control: 'slow' })
  await controls(page).getByRole('button', { name: 'Use the back camera' }).click()
  await expect(words(page)).toHaveText('Switching to the back camera…')
  await expect(now(page, 'Blue room', 'camera')).toHaveText('Front')
  await change(page, BLUE, { control: 'answers' })
  await page.clock.runFor(500)
  await expect(now(page, 'Blue room', 'camera')).toHaveText('Back')
  await change(page, BLUE, { cameraFails: true })
  await controls(page).getByRole('button', { name: 'Use the front camera' }).click()
  await page.clock.runFor(500)
  await expect(words(page)).toHaveText('Not switched: the other camera gave no picture.')
  await expect(now(page, 'Blue room', 'camera')).toHaveText('Back')
  await change(page, BLUE, { camera: { facing: 'environment', can: false } })
  await page.clock.runFor(500)
  await expect(opener(page, 'Blue room', 'Camera')).toHaveCount(0)
  await expect(controls(page).locator('.room-control__panel')).toHaveCount(0)
})

test('shows only the light where the iPad’s page can’t change the sound', async ({ page }) => {
  await start(page, { facts: { [BLUE]: { sound: null } } })
  await expect(now(page)).toHaveText('35%')
  await expect(opener(page, 'Blue room', 'Sound')).toHaveCount(0)
})

test('follows somebody else’s change, and says when a change was not made', async ({ page }) => {
  await page.setViewportSize(PHONES[0]!)
  await start(page)
  await opener(page).click()
  await page.evaluate(id => { (window as unknown as { room: (id: string) => { light: { level: number } } }).room(id).light.level = 60 }, BLUE)
  await page.clock.runFor(500)
  await expect(now(page)).toHaveText('60%')
  await change(page, BLUE, { control: 'slow' })
  await controls(page).getByRole('button', { name: 'Darker' }).click()
  await page.clock.runFor(7_000)
  await expect(words(page)).toContainText('No answer from the iPad')
  await expect(page.getByText('Live', { exact: true })).toBeVisible()
})

test('isn’t there unless our server offers it, and an older iPad page only gets a line', async ({ page }) => {
  await start(page, { canControl: false })
  await expect(page.locator('.room-control')).toHaveCount(0)
  await start(page, { facts: { [BLUE]: { control: 'old' } } })
  await page.clock.runFor(30_000)
  await expect(controls(page)).toHaveText('To change the light from here, reload RiseLight on the iPad.')
  await expect(page.getByText('Live', { exact: true })).toBeVisible()
  await shot(page, 'old-ipad')
})

for (const size of PHONES) {
  test(`is easy to reach and covers nothing at ${size.width} by ${size.height}`, async ({ page }) => {
    await page.setViewportSize(size)
    for (const letters of [1, 1.3]) {
      await start(page, { letters })
      await expect(now(page)).toHaveText('35%')
      if (letters === 1) await shot(page, `closed-${size.width}`)
      await opener(page).click()
      if (letters === 1) await shot(page, `open-${size.width}`)
      await expect(controls(page).getByRole('switch')).toBeInViewport({ ratio: 1 })
      expect(await onTop(page)).toEqual([])
      expect(await outOfReach(page, '.room-control__panel')).toEqual([])
      for (const part of ['Sound', 'Camera']) {
        await opener(page, 'Blue room', part).click()
        await shot(page, `${part.toLowerCase()}-${size.width}${letters === 1 ? '' : '-larger'}`)
        await expect(page.locator('.room-picture')).toBeInViewport({ ratio: 1 })
        await expect(controls(page).locator('.room-control__panel button').first()).toBeInViewport({ ratio: 1 })
        expect(await onTop(page)).toEqual([])
        expect(await outOfReach(page, '.room-control__panel')).toEqual([])
      }
    }
    await start(page, { facts: { [BLUE]: { state: 'reconnecting', arriving: false } } })
    await page.clock.runFor(60_000)
    await shot(page, `lost-${size.width}`)
    expect(await onTop(page)).toEqual([])
  })

  test(`changes each of two rooms by itself at ${size.width} by ${size.height}`, async ({ page }) => {
    await page.setViewportSize(size)
    await start(page, { names: ['Blue room', 'Green room'], both: true })
    await expect(now(page, 'Green room')).toHaveText('35%')
    await shot(page, `two-closed-${size.width}`)
    await opener(page, 'Green room').click()
    await shot(page, `two-open-${size.width}`)
    expect(await onTop(page)).toEqual([])
    expect(await outOfReach(page, '.room-control__panel')).toEqual([])
    await controls(page, 'Green room').getByRole('button', { name: 'Darker' }).click()
    await page.clock.runFor(500)
    await expect(now(page, 'Green room')).toHaveText('30%')
    await expect(now(page)).toHaveText('35%')
  })
}
