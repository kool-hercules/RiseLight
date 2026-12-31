import QRCode from 'qrcode'
import { expect, test, type Page } from './fixtures'
import { BLUE, change, GREEN, openWatching, type Scene } from './watching/open'
import { outOfReach } from './watching/sight'

// From "Blue room is off" to its picture: the real page and the real scanner,
// looking at a QR code through a camera drawn on a canvas. The family API is
// stubbed; tests/nurseryClaimsDatabase.test.ts has the server's side.

// As random as real ones: a pattern of one letter is hard on a scanner.
const CLAIM = 'q7Zt3LwXb0KcVnR5uYhE1sGdJfA9mPoT-2iWkUe8xNa'
const INVITE = 'H4yBv_6MjQrC1zDgSl7OpKtF0wIuXe3ZnTa9LmYbRc5'
const code = (query: string): string => `https://riselight.example/monitor/?${query}`
const LONG = ['Maximiliana-Alexandrina Montgomeryshire', 'Bartholomew Christopherson-Featherstone']
const off = { picture: 'none', arriving: false } as const
const PANEL = '[data-testid=add-instead]'

test.use({ hasTouch: true })

/** What the phone's camera sees from now on, in a hand that never holds still. Without a text, no code. */
const holdUp = async (page: Page, text?: string): Promise<void> => {
  const modules = text ? QRCode.create(text, {}).modules : { size: 1, data: [0] }
  await page.evaluate(([size, dark]) => { Object.assign(window, { seen: { size, dark } }) }, [modules.size, [...modules.data]] as const)
}
interface Asked { claim: string; displayName?: string; replaceNurseryId?: string }
const open = async (page: Page, scene: Scene, payload = code(`claim=${CLAIM}#nursery=Fox+nursery`)) => {
  const api = { asked: [] as Asked[], confirmed: 0, status: 'pending', redeem: null as { status: number; error: string } | null, on: false }
  // WebKit on Linux often never shows a canvas's stream, so there the scanner reads the canvas itself.
  await page.addInitScript(drawn => {
    // From before the test takes over the clock: a camera sends pictures all the time.
    const every = window.setInterval.bind(window)
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: async () => {
      const canvas = document.createElement('canvas')
      canvas.width = canvas.height = 480
      const draw = canvas.getContext('2d')!
      const paint = (): void => {
        const { size, dark } = (window as unknown as { seen: { size: number; dark: number[] } }).seen
        draw.fillStyle = '#fff'
        draw.fillRect(0, 0, 480, 480)
        draw.fillStyle = '#000'
        draw.save()
        draw.translate(240, 240)
        draw.rotate((Math.random() - 0.5) / 5)
        const dot = (300 + Math.random() * 80) / size
        draw.scale(dot, dot)
        dark.forEach((on, at) => { if (on) draw.fillRect(at % size - size / 2, Math.floor(at / size) - size / 2, 1.02, 1.02) })
        draw.restore()
      }
      paint()
      every(paint, 100)
      const stream = canvas.captureStream()
      if (!drawn) return stream
      const { drawImage } = CanvasRenderingContext2D.prototype
      const ours = (video: HTMLVideoElement): boolean => video.srcObject === stream
      CanvasRenderingContext2D.prototype.drawImage = function (this: CanvasRenderingContext2D, picture: CanvasImageSource, ...where: number[]) {
        const from = picture instanceof HTMLVideoElement && ours(picture) ? canvas : picture
        return (drawImage as (...all: unknown[]) => void).call(this, from, ...where)
      } as typeof drawImage
      for (const [name, value] of Object.entries({ videoWidth: 480, videoHeight: 480, readyState: 4, currentTime: 1, paused: false })) {
        const own = [HTMLVideoElement.prototype, HTMLMediaElement.prototype].map(kind => Object.getOwnPropertyDescriptor(kind, name)).find(Boolean)!
        Object.defineProperty(HTMLVideoElement.prototype, name, { ...own, get() { return ours(this as HTMLVideoElement) ? value : own.get!.call(this) as unknown } })
      }
      return stream
    } } })
  }, test.info().project.name === 'webkit')
  await openWatching(page, scene)
  await page.route('**/nursery-claims**', async route => {
    const request = route.request()
    const path = new URL(request.url()).pathname.split('/').at(-1)
    if (path === 'redeem') {
      if (api.redeem) return route.fulfill({ status: api.redeem.status, json: { error: api.redeem.error } })
      api.asked.push(request.postDataJSON() as Asked)
      return route.fulfill({ status: 202, json: { requestId: 'r1', fingerprint: '482 109', status: 'pending' } })
    }
    if (path === 'nursery-claims') return route.fulfill({ json: { request: null } })
    if (request.method() === 'GET') return route.fulfill({ json: { status: api.status } })
    api.confirmed++
    return route.fulfill({ json: { status: 'approved', nursery: { id: BLUE, displayName: 'Blue room' }, disconnected: true } })
  })
  await holdUp(page, payload)
  return api
}
/** Lets the page's clock run until something is there. */
const until = async (page: Page, text: string | RegExp): Promise<void> => {
  await expect(async () => {
    await page.clock.runFor(500)
    await expect(page.locator(PANEL).getByText(text).first()).toBeVisible({ timeout: 100 })
  }).toPass({ timeout: 20_000 })
}
const panel = (page: Page) => page.locator(PANEL)
/** A moment later: Vue ignores a tap in the very millisecond a button appeared, and this clock can stand still. */
const tap = async (page: Page, name: string | RegExp): Promise<void> => {
  await page.clock.runFor(20)
  await panel(page).getByRole('button', { name }).click()
}

test('a room that is off gets its iPad back, and only the last tap changes anything', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 664 })
  const api = await open(page, { off: [BLUE], facts: { [BLUE]: off } })
  await expect(page.getByText('Blue room is off', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Reconnect its iPad' }).click()
  await until(page, 'Which room is this iPad in?')
  await expect(panel(page).locator('.add__room b')).toHaveText(['Blue room', 'A new room', 'Green room'])
  expect(api.asked).toEqual([])
  await tap(page, /^Blue room/)
  await until(page, 'Now look at the iPad')
  await expect(panel(page)).toContainText('482 109')
  expect(api.asked).toEqual([{ claim: CLAIM, replaceNurseryId: BLUE }])
  await page.clock.runFor(6_000)
  await expect(panel(page).getByRole('button', { name: 'Confirm' })).toHaveCount(0)
  api.status = 'confirm'
  await until(page, 'Use this iPad for Blue room?')
  expect(api.confirmed).toBe(0)
  await tap(page, 'Confirm')
  await until(page, 'Blue room has its new iPad')
  expect(api.confirmed).toBe(1)
  await change(page, BLUE, { picture: 'moving', arriving: true })
  await tap(page, 'See Blue room')
  await expect(panel(page)).toHaveCount(0)
  await expect(page.locator('.watch__strip')).toContainText('Blue room')
})

test('a room that works takes one more tap', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 664 })
  const api = await open(page, {})
  await page.getByRole('button', { name: 'More' }).click()
  await page.getByRole('button', { name: /Scan an iPad’s code/ }).click()
  await until(page, 'Which room is this iPad in?')
  await tap(page, /^Green room/)
  await until(page, 'Green room is working now')
  expect(api.asked).toEqual([])
  await tap(page, 'Replace its iPad')
  await until(page, 'Now look at the iPad')
  expect(api.asked).toEqual([{ claim: CLAIM, replaceNurseryId: GREEN }])
})

test('says what the scanned code is, and reads one made for iPads and phones', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 664 })
  const api = await open(page, { off: [BLUE], facts: { [BLUE]: off } }, code(`invite=${INVITE}`))
  await page.getByRole('button', { name: 'Reconnect its iPad' }).click()
  await until(page, 'That code is for adding a phone')
  await holdUp(page, 'https://example.com/menu')
  await tap(page, 'Scan again')
  await until(page, 'That’s not a RiseLight code')
  await holdUp(page, code(`invite=${INVITE}&claim=${CLAIM}`))
  await tap(page, 'Scan again')
  await until(page, 'Which room is this iPad in?')
  api.redeem = { status: 410, error: 'expired' }
  await tap(page, /^Blue room/)
  await until(page, 'That code ran out')
  api.redeem = null
  await tap(page, 'Scan the new code')
  await until(page, 'Now look at the iPad')
  expect(api.asked).toEqual([{ claim: CLAIM, replaceNurseryId: BLUE }])
})

for (const viewport of [{ width: 390, height: 664 }, { width: 320, height: 568 }, { width: 770, height: 340 }, { width: 568, height: 320 }]) {
  for (const both of [false, true]) {
    for (const letters of [1, 1.35]) {
      test(`everything is in reach, ${both ? 'both rooms' : 'one room'}, ${viewport.width}x${viewport.height}, letters x${letters}`, async ({ page }) => {
        await page.setViewportSize(viewport)
        const api = await open(page, { names: LONG, both, letters, off: [BLUE], facts: { [BLUE]: off } })
        const button = page.getByRole('button', { name: /^Reconnect/ })
        await button.scrollIntoViewIfNeeded()
        // All but a pixel of its height, which rounding can take.
        await expect(button).toBeInViewport({ ratio: 0.97 })
        const inReach = async (): Promise<void> => { expect(await outOfReach(page, PANEL)).toEqual([]) }
        await holdUp(page)
        await button.click()
        await expect(panel(page).getByLabel('QR scanner preview')).toBeVisible()
        await inReach()
        await holdUp(page, code(`claim=${CLAIM}`))
        await until(page, 'Which room is this iPad in?')
        await inReach()
        await tap(page, new RegExp(`^${LONG[1]}`))
        await until(page, `${LONG[1]} is working now`)
        await inReach()
        await tap(page, 'Choose another room')
        await tap(page, /^A new room/)
        await until(page, 'What do you call this room?')
        await inReach()
        await tap(page, 'Choose another room')
        await tap(page, new RegExp(`^${LONG[0]}`))
        await until(page, 'Now look at the iPad')
        await inReach()
        api.status = 'confirm'
        await until(page, `Use this iPad for ${LONG[0]}?`)
        await inReach()
        await tap(page, 'Confirm')
        await until(page, `${LONG[0]} has its new iPad`)
        await inReach()
      })
    }
  }
}

test('a lost room still says so, and rings, over the scanner', async ({ page }) => {
  // Two minutes of the page's clock, with the scanner at work: over 20 s in WebKit.
  test.setTimeout(90_000)
  await page.setViewportSize({ width: 390, height: 664 })
  await open(page, { both: true, ring: 'on', off: [BLUE], facts: { [BLUE]: off } })
  await page.getByTestId('room-name').first().click()
  await page.clock.runFor(4_000)
  await page.getByRole('button', { name: /^Reconnect/ }).click()
  await until(page, 'Which room is this iPad in?')
  await change(page, GREEN, { state: 'reconnecting', arriving: false })
  await page.clock.runFor(130_000)
  await expect(page.getByText(/^No sound from Green room since/)).toBeInViewport({ ratio: 1 })
  await expect(page.getByRole('button', { name: 'Stop Green room alarm' })).toBeInViewport({ ratio: 1 })
  await page.getByRole('button', { name: 'Stop Green room alarm' }).click()
  await expect(panel(page)).toContainText('Which room is this iPad in?')
})
