import { expect, test, type Page } from './fixtures'
import { outOfReach } from './watching/sight'
import { BLUE, change, GREEN, openWatching, type Scene } from './watching/open'

// Hold to talk, on the real watching page: where the button is, and what it says and does with the microphone.

const VIEWS = [{ width: 390, height: 664 }, { width: 320, height: 568 }, { width: 770, height: 340 }, { width: 568, height: 320 }]
const LONG = ['Maximiliana-Alexandrina Montgomeryshire', 'Bartholomew Christopherson-Featherstone']
const talk = (page: Page) => page.getByTestId('talk')
const shot = async (page: Page, name: string): Promise<void> => {
  if (!process.env.SHOTS) return
  await page.waitForTimeout(700)
  await page.screenshot({ path: `${process.env.SHOTS}/talk-${name}.png` })
}
type Mic = { asked: number; on: () => boolean }
const microphone = (page: Page) => page.evaluate(() => { const { asked, on } = (window as unknown as { mic: Mic }).mic; return { asked, on: on() } })
/** A silent microphone, and a home address where the browser hides its own. */
const open = async (page: Page, scene: Scene = {}, refuse = false): Promise<void> => {
  await page.addInitScript(refuse => {
    let track: MediaStreamTrack | undefined
    const mic = Object.assign(window, { mic: { asked: 0, on: () => track?.readyState === 'live' } }).mic
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: async () => {
      mic.asked++
      if (refuse) throw new DOMException('no', 'NotAllowedError')
      const stream = new AudioContext().createMediaStreamDestination().stream
      track = stream.getAudioTracks()[0]
      return stream
    } } })
    Object.defineProperty(RTCPeerConnection.prototype, 'localDescription', { get: () => ({ type: 'offer', sdp: 'v=0\r\nm=audio 9 x\r\na=candidate:1 1 udp 1 192.168.1.20 5000 typ host\r\n' }) })
  }, refuse)
  await openWatching(page, { ...scene, facts: { [BLUE]: { talk: 'ready' }, [GREEN]: { talk: 'ready' }, ...scene.facts } })
}
const down = async (page: Page, at = 0): Promise<void> => {
  const { x, y, width, height } = (await talk(page).nth(at).boundingBox())!
  await page.mouse.move(x + width / 2, y + height / 2)
  await page.mouse.down()
}

for (const viewport of VIEWS) for (const letters of [1, 1.4]) for (const both of [false, true]) {
  const what = `${viewport.width}x${viewport.height}${both ? '-two' : ''}${letters > 1 ? '-large' : ''}`
  test(`is easy to hit, covers nothing and never moves: ${what}`, async ({ page }) => {
    await page.setViewportSize(viewport)
    await open(page, { both, letters, names: letters > 1 ? LONG : undefined })
    await expect(talk(page)).toHaveCount(both ? 2 : 1)
    await expect(talk(page).first()).toHaveText('Hold to talk')
    await shot(page, what)
    await talk(page).first().scrollIntoViewIfNeeded()
    const before = (await talk(page).first().boundingBox())!
    expect(before.height).toBeGreaterThanOrEqual(43.5)
    expect(before.width).toBeGreaterThanOrEqual(120)
    expect(before.x).toBeGreaterThanOrEqual(-1)
    expect(before.x + before.width).toBeLessThanOrEqual(viewport.width + 1)
    if (letters === 1) expect(await outOfReach(page, '.talk')).toEqual([])
    await change(page, BLUE, { hearsTalk: false })
    await down(page)
    await page.clock.runFor(4_000)
    await expect(talk(page).first()).toHaveText('They can’t hear you')
    expect(await talk(page).first().boundingBox()).toEqual(before)
    await shot(page, `${what}-unheard`)
    await page.mouse.up()
  })
}

for (const viewport of VIEWS) for (const both of [false, true]) {
  const what = `controls-${viewport.width}x${viewport.height}${both ? '-two' : ''}`
  test(`has the room's controls under it, and neither is in the other's way: ${what}`, async ({ page }) => {
    await page.setViewportSize(viewport)
    await open(page, { both, canControl: true })
    const light = page.getByRole('button', { name: /^Light in / }).first()
    await expect(light).toBeVisible()
    await shot(page, what)
    expect(await outOfReach(page, '.talk')).toEqual([])
    expect(await outOfReach(page, '.room-control')).toEqual([])
    await talk(page).first().scrollIntoViewIfNeeded()
    const before = (await talk(page).first().boundingBox())!
    await down(page)
    await page.clock.runFor(2_000)
    await expect(talk(page).first()).toHaveText('Talking. Let go to stop')
    expect(await talk(page).first().boundingBox()).toEqual(before)
    await shot(page, `${what}-talking`)
    await page.mouse.up()
    await light.click()
    await page.getByRole('button', { name: 'Brighter' }).first().click()
    await page.clock.runFor(500)
    await expect(page.getByTestId('light-now').first()).toHaveText('40%')
  })
}

test('is not there where the iPad says nothing of it', async ({ page }) => {
  await open(page, { facts: { [BLUE]: { talk: null } } })
  await expect(page.locator('.room-strip')).toBeVisible()
  await expect(talk(page)).toHaveCount(0)
})

test('asks for the microphone on the first press only, and has it on only while held', async ({ page }) => {
  await open(page)
  expect(await microphone(page)).toEqual({ asked: 0, on: false })
  await down(page)
  await expect.poll(() => microphone(page)).toEqual({ asked: 1, on: true })
  await page.clock.runFor(2_000)
  await expect(talk(page)).toHaveText('Talking. Let go to stop')
  await expect(page.getByTestId('talk-microphone')).toBeVisible()
  await shot(page, 'talking')
  await page.mouse.up()
  expect((await microphone(page)).on).toBe(false)
  await expect(page.getByTestId('talk-microphone')).toHaveCount(0)
  await expect(talk(page)).toHaveText('Hold to talk')
})

test('talks to the held room alone while two are on', async ({ page }) => {
  await open(page, { both: true })
  await down(page, 1)
  await expect.poll(async () => (await microphone(page)).on).toBe(true)
  await page.clock.runFor(2_000)
  await expect(talk(page).nth(1)).toHaveText('Talking. Let go to stop')
  await expect(talk(page).nth(0)).toHaveText('Hold to talk')
  await shot(page, 'talking-two')
  await page.mouse.up()
})

test('lets go of the microphone when the connection drops under the finger', async ({ page }) => {
  await open(page)
  await down(page)
  await expect.poll(async () => (await microphone(page)).on).toBe(true)
  await change(page, BLUE, { state: 'reconnecting' })
  await page.clock.runFor(500)
  expect((await microphone(page)).on).toBe(false)
  await expect(talk(page)).toHaveText('They can’t hear you')
  await page.mouse.up()
})

test('says what to do when the microphone is refused, and when somebody else talks', async ({ page }) => {
  await open(page, {}, true)
  await down(page)
  await expect(talk(page)).toHaveText('Allow the microphone to talk')
  await shot(page, 'refused')
  await page.mouse.up()
  await change(page, BLUE, { talk: 'busy-alive' })
  await page.clock.runFor(7_000)
  await expect(talk(page)).toHaveText('Someone else is talking')
  await shot(page, 'busy')
})

test('the room says who talks in place of Live, and never in place of a warning', async ({ page }) => {
  await open(page, { both: true })
  const says = (at: number) => page.locator('.room-strip__status').nth(at)
  await page.clock.runFor(2_000)
  await expect(says(0)).toHaveText('Live')
  await change(page, BLUE, { talk: 'busy-alive' })
  await page.clock.runFor(2_000)
  await expect(says(0)).toHaveText('Someone’s talking')
  await expect(says(1)).toHaveText('Live')
  await shot(page, 'someone-two')
  // Nobody hears it for a minute, and nobody is warned for that.
  await page.clock.runFor(60_000)
  await expect(page.getByTestId('room-alert')).toHaveCount(0)
  // Unless its iPad no longer hears its own microphone.
  await change(page, BLUE, { talk: 'busy' })
  await page.clock.runFor(36_000)
  await expect(says(0)).not.toHaveText('Someone’s talking')
  await expect(page.getByTestId('room-alert')).toHaveCount(1)
  await change(page, BLUE, { talk: 'ready' })
  await page.clock.runFor(5_000)
  await expect(says(0)).toHaveText('Live')
  await change(page, BLUE, { arriving: false })
  await page.clock.runFor(5_000)
  await expect(says(0)).toHaveText('No sound arriving')
})

test('says to wait a moment after the longest talk', async ({ page }) => {
  await open(page)
  await change(page, BLUE, { talk: 'pause' })
  await page.clock.runFor(2_000)
  await expect(talk(page)).toHaveText('Wait a moment to talk again')
  await shot(page, 'pause')
  await down(page)
  await page.mouse.up()
  expect((await microphone(page)).asked).toBe(0)
})

test('one room on its own says it too, and a click without a press starts and stops, as VoiceOver does it', async ({ page }) => {
  await open(page)
  const says = page.locator('.room-strip__status')
  await change(page, BLUE, { talk: 'busy-alive' })
  await page.clock.runFor(2_000)
  await expect(says).toHaveText('Someone’s talking')
  await shot(page, 'someone')
  await change(page, BLUE, { talk: 'ready' })
  await page.clock.runFor(2_000)
  await talk(page).dispatchEvent('click')
  await expect.poll(async () => (await microphone(page)).on).toBe(true)
  await page.clock.runFor(2_000)
  await expect(talk(page)).toHaveText('Talking. Tap to stop')
  await expect(says).toHaveText('You’re talking')
  await shot(page, 'tap-to-stop')
  await talk(page).dispatchEvent('click')
  expect((await microphone(page)).on).toBe(false)
  await expect(talk(page)).toHaveText('Hold to talk')
})
