import { buildSync } from 'esbuild'
import { join } from 'node:path'
import { expect, test, type Page } from './fixtures'
import { loudness, silence } from './silence'
import { BLUE, change, GREEN, openWatching } from './watching/open'

// Something else on the phone takes the page's sound after it has played: another
// app, a call. A computer has no such thing, so the browser's real sound is stopped
// behind the page's back instead. Only an iPhone shows what iOS itself does. The
// name of this file is what makes WebKit run it too (playwright.config.ts).

const bundle = buildSync({
  entryPoints: [join(process.cwd(), 'utils/listenContext.ts')], bundle: true, format: 'iife', globalName: 'Listen', write: false, logLevel: 'silent'
}).outputFiles[0]!.text

const ringBundle = buildSync({
  entryPoints: [join(process.cwd(), 'utils/roomAlarm.ts')], bundle: true, format: 'iife', globalName: 'Ring', write: false, logLevel: 'silent'
}).outputFiles[0]!.text

type Shared = typeof import('../utils/listenContext')
interface Own { Listen: Shared; context: AudioContext }

const open = async (page: Page): Promise<void> => {
  await silence(page)
  await page.goto('/')
  await page.setContent('<!doctype html><title>sound</title><button>Listen</button>')
  await page.addScriptTag({ content: bundle })
  await page.evaluate(() => {
    const own = window as unknown as Own
    own.context = own.Listen.holdListenContext({}, () => undefined)!
    document.querySelector('button')!.addEventListener('click', () => { void own.Listen.resumeListenContext() })
  })
}
const plays = (page: Page): Promise<boolean> => page.evaluate(() => (window as unknown as Own).Listen.listenContextPlays())
const hold = (page: Page) => page.evaluate(() => (window as unknown as Own).Listen.listenHold.value)
const take = (page: Page): Promise<void> => page.evaluate(() => (window as unknown as Own).context.suspend())

test.describe('in the browser itself', () => {
  // The script goes into an empty page here, not into RiseLight's own.
  test.use({ bypassCSP: true })

  test('one tap is enough: sound that is taken comes back by itself', async ({ page }) => {
    await open(page)
    await page.waitForTimeout(3_000)
    expect(await hold(page)).toBeNull()
    await page.getByRole('button').click()
    await expect.poll(() => plays(page)).toBe(true)
    await page.waitForTimeout(1_500)
    await take(page)
    expect(await plays(page)).toBe(false)
    await expect.poll(() => plays(page), { timeout: 8_000 }).toBe(true)
    expect(await hold(page)).toBeNull()
    // Again and again: it comes back, and is not called well.
    await take(page)
    await expect.poll(() => plays(page), { timeout: 8_000 }).toBe(true)
    expect(await hold(page)).toMatchObject({ again: true })
  })
})

const LONG = ['Maximiliana-Alexandrina Montgomeryshire', 'Bartholomew Christopherson-Featherstone']
for (const viewport of [{ width: 390, height: 664 }, { width: 320, height: 568 }, { width: 568, height: 320 }]) {
  for (const both of [false, true]) test(`says what has the sound, ${viewport.width}x${viewport.height}, ${both ? 'both rooms, one off' : 'one room'}`, async ({ page }) => {
    await page.setViewportSize(viewport)
    await openWatching(page, { both, ring: 'on', names: LONG, letters: 1.4, off: both ? [GREEN] : [], facts: both ? { [GREEN]: { picture: 'none', arriving: false } } : {} })
    const words = page.getByTestId('sound-taken')
    // Sound has played: the first tap was made.
    await page.getByTestId('tap-to-listen').click()
    await page.clock.runFor(1_000)
    await expect(words).toHaveCount(0)
    await expect(page.getByTestId('tap-to-listen')).toHaveCount(0)
    for (const [facts, said] of [
      [{ taken: true, again: false, tap: false }, 'Another app or a call is using this device’s sound'],
      [{ taken: true, again: false, tap: true }, 'Tap to try again. If the RiseLight app or another page is open here too, close it.'],
      [{ taken: true, again: true, tap: false }, 'The sound keeps stopping'],
      [{ taken: false, again: false, tap: true, broken: true, oneRoom: true }, `This device can’t play the sound${both ? ' from ' : ''}`]
    ] as const) {
      await change(page, BLUE, { blocked: true, hold: facts })
      await page.clock.runFor(1_000)
      await expect(words).toContainText(said)
      await expect(page.getByText('Live', { exact: true })).toHaveCount(0)
      await expect(page.getByText(/tap to (listen|hear)/i).filter({ visible: true })).toHaveCount(0)
      await expect(page.getByText(/until you tap/)).toHaveCount(0)
      const box = (await page.getByTestId('tap-to-listen').boundingBox())!
      expect(box.y).toBeGreaterThanOrEqual(-1)
      expect(box.y + box.height).toBeLessThanOrEqual(viewport.height + 1)
      if (process.env.SHOTS) await page.waitForTimeout(700).then(() => page.screenshot({ path: `${process.env.SHOTS}/${viewport.width}-${both ? 'both' : 'one'}-${'broken' in facts ? 'broken' : facts.again ? 'again' : facts.tap ? 'tap' : 'taken'}.png` }))
    }
    await change(page, BLUE, { blocked: false, hold: null })
    await page.clock.runFor(1_000)
    await expect(words).toHaveCount(0)
    await expect(page.getByText('Live', { exact: true })).toHaveCount(1)
  })
}

test('the site’s own rules let the second ring load', async ({ page }) => {
  await page.goto('/')
  const seconds = await page.evaluate(async source => {
    const make = (0, eval)(`${source}; Ring.alarmFile`) as (room: number) => Blob
    const ring = new Audio(URL.createObjectURL(make(0)))
    return new Promise<number | string>(resolve => {
      ring.onloadedmetadata = () => resolve(ring.duration)
      ring.onerror = () => resolve(ring.error?.message || 'refused')
    })
  }, ringBundle)
  expect(seconds).toBeCloseTo(1.6, 1)
})

// The room arrives and this device plays none of it: a parent who sleeps has to be woken all the same.
for (const viewport of [{ width: 390, height: 664 }, { width: 320, height: 568 }, { width: 568, height: 320 }]) {
  for (const both of [false, true]) test(`a room that can’t be played here is lost, and rings both ways, ${viewport.width}x${viewport.height}, ${both ? 'both rooms' : 'one room'}`, async ({ page }) => {
    await page.setViewportSize(viewport)
    await page.addInitScript(() => {
      const own = window as unknown as { rings: Set<HTMLMediaElement> }
      own.rings = new Set()
      const play = HTMLMediaElement.prototype.play
      HTMLMediaElement.prototype.play = function (this: HTMLMediaElement) { if (this.loop) own.rings.add(this); return play.call(this) }
    })
    const second = () => page.evaluate(() => [...(window as unknown as { rings: Set<HTMLMediaElement> }).rings].filter(ring => !ring.paused && !ring.muted && ring.currentTime > 0).length)
    await openWatching(page, { both, ring: 'on' })
    await page.getByTestId('tap-to-listen').click()
    await page.clock.runFor(3_000)
    await change(page, BLUE, { blocked: true, silentHere: true, hold: { taken: false, again: false, tap: true, broken: true, oneRoom: true } })
    await page.clock.runFor(5_000)
    await expect(page.getByTestId('sound-taken')).toContainText('you may not hear the alarm')
    await expect(page.getByTestId('ring-line')).toContainText('Rings after 2 min, but you may not hear it here')
    await page.clock.runFor(28_000)
    await expect(page.getByText('No sound from Blue room since 10:07 PM')).toBeInViewport({ ratio: 1 })
    await expect(page.getByTestId('sound-taken')).toBeInViewport({ ratio: 1 })
    expect(await second()).toBe(0)
    await page.clock.runFor(95_000)
    const stop = page.getByRole('button', { name: /^Stop .*alarm$/ })
    await expect(stop).toBeInViewport({ ratio: 1 })
    await expect.poll(second).toBe(1)
    await expect.poll(() => loudness(page)).toBeGreaterThan(.1)
    if (process.env.SHOTS) await page.waitForTimeout(700).then(() => page.screenshot({ path: `${process.env.SHOTS}/deaf-${viewport.width}-${both ? 'both' : 'one'}.png` }))
    await stop.click()
    await expect(stop).toHaveCount(0)
    await expect.poll(second).toBe(0)
  })
}
