import { buildSync } from 'esbuild'
import { join } from 'node:path'
import { expect, test, type Page } from './fixtures'
import { silence } from './silence'
import { BLUE, change, GREEN, openWatching } from './watching/open'

// Something else on the phone takes the page's sound after it has played: another
// app, a call. A computer has no such thing, so the browser's real sound is stopped
// behind the page's back instead. Only an iPhone shows what iOS itself does. The
// name of this file is what makes WebKit run it too (playwright.config.ts).

const bundle = buildSync({
  entryPoints: [join(process.cwd(), 'utils/listenContext.ts')], bundle: true, format: 'iife', globalName: 'Listen', write: false, logLevel: 'silent'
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
