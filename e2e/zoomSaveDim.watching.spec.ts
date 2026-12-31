import { readFileSync } from 'node:fs'
import { expect, test, type Page } from './fixtures'
import { BLUE, change, GREEN, openWatching, type Scene } from './watching/open'

// Zoom, pictures saved to the phone and the dim screen, on the real watching
// page (watching/viewer.ts says what stands in). The name of this file is what
// makes WebKit run it too (playwright.config.ts).

const PHONES = [{ width: 390, height: 664 }, { width: 320, height: 568 }, { width: 770, height: 340 }, { width: 568, height: 320 }]
/** Where the warnings have the least room. The others are for the zoom: all of both takes CI minutes more. */
const SMALL = [PHONES[1], PHONES[3]]
const LONG = ['Maximiliana-Alexandrina Montgomeryshire', 'Bartholomew Christopherson-Featherstone']
const lose = { state: 'reconnecting', arriving: false }
const live = (page: Page) => page.getByText('Live', { exact: true })
const dim = (page: Page) => page.getByTestId('dim')
const picture = (page: Page, at = 0) => page.locator('.room-picture__tap').nth(at)

test.use({ hasTouch: true })

type Point = [x: number, y: number]
/** Fingers on one picture, each along its own way; places are parts of the picture's frame. */
const fingers = (page: Page, at: number, ...ways: [from: Point, to: Point][]): Promise<void> => picture(page, at).evaluate((element, ways) => {
  const box = element.getBoundingClientRect()
  const send = (type: string, id: number, [x, y]: number[]) => element.querySelector('video')!.dispatchEvent(new PointerEvent(type, {
    pointerId: id + 10, pointerType: 'touch', isPrimary: !id, bubbles: true, cancelable: true, clientX: box.left + box.width * x!, clientY: box.top + box.height * y!
  }))
  ways.forEach(([from], id) => send('pointerdown', id, from))
  for (let step = 1; step <= 10; step++) ways.forEach(([from, to], id) => send('pointermove', id, from.map((start, axis) => start + (to[axis]! - start) * step / 10)))
  ways.forEach(([, to], id) => send('pointerup', id, to))
}, ways)
const pinch = (page: Page, at = 0): Promise<void> => fingers(page, at, [[.45, .5], [.2, .5]], [[.55, .5], [.8, .5]])
const doubleTap = async (page: Page, at = 0): Promise<void> => {
  const box = (await picture(page, at).boundingBox())!
  await page.mouse.dblclick(box.x + box.width * .5, box.y + box.height * .5)
  await page.waitForTimeout(300)
}
/** The picture against its frame. */
const sizes = (page: Page, at = 0) => picture(page, at).evaluate(element => {
  const frame = element.getBoundingClientRect(), video = element.querySelector('video')!.getBoundingClientRect()
  return { frame: frame.width, frameLeft: frame.left, width: video.width, left: video.left, right: video.right, frameRight: frame.right }
})
/** Where every control and warning stands. */
const places = (page: Page): Promise<string[]> => page.evaluate(() => [...document.querySelectorAll('button:not(.room-picture__tap), .room-strip, .watch-notices, [data-testid=room-alert], .room-alarm')]
  .map(element => { const { x, y, width, height } = element.getBoundingClientRect(); return [element.className, x, y, width, height].join(' ') }))
/** What can be tapped, or read, only through something else. */
const covered = (page: Page): Promise<string[]> => page.evaluate(() => [...document.querySelectorAll('.room-alarm, [data-testid=room-alert], .tap-to-listen, .room-alarm__stop, .room-tile__stop, [data-testid=dim-may-sleep]')].flatMap(element => {
  const { left, right, top, bottom } = element.getBoundingClientRect()
  const there = document.elementFromPoint((left + right) / 2, (top + bottom) / 2)
  const seen = top >= -1 && bottom <= innerHeight + 1 && left >= -1 && right <= innerWidth + 1 && there && (element.contains(there) || there.contains(element))
  return seen ? [] : [element.textContent!.trim()]
}))
/** The brightest and the usual light of what is really on the screen, 0 to 255, and how much of it is a warning's red or amber. */
const light = async (page: Page): Promise<{ mean: number; red: number; amber: number }> => {
  const shot = (await page.screenshot({ scale: 'css' })).toString('base64')
  return page.evaluate(async shot => {
    const image = await createImageBitmap(new Blob([Uint8Array.from(atob(shot), letter => letter.charCodeAt(0))]))
    const canvas = document.createElement('canvas')
    ;[canvas.width, canvas.height] = [image.width, image.height]
    const draw = canvas.getContext('2d')!
    draw.drawImage(image, 0, 0)
    const { data } = draw.getImageData(0, 0, canvas.width, canvas.height)
    let [sum, red, amber] = [0, 0, 0]
    for (let at = 0; at < data.length; at += 4) {
      const [r, g, b] = [data[at]!, data[at + 1]!, data[at + 2]!]
      sum += (r + g + b) / 3
      if (Math.abs(r - 220) < 12 && Math.abs(g - 38) < 12 && Math.abs(b - 38) < 12) red++
      if (Math.abs(r - 251) < 12 && Math.abs(g - 191) < 12 && Math.abs(b - 36) < 20) amber++
    }
    return { mean: sum / (data.length / 4), red, amber }
  }, shot)
}
const goDark = async (page: Page): Promise<void> => {
  await page.getByRole('button', { name: 'More' }).click()
  await page.getByRole('button', { name: 'Dim the screen for the night' }).click()
  await expect(dim(page)).toBeVisible()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(dim(page)).toHaveCSS('opacity', '1')
}
const start = async (page: Page, scene: Scene): Promise<void> => {
  await openWatching(page, scene)
  await page.getByTestId('room-name').first().click()
  await page.clock.runFor(4_000)
}

for (const viewport of PHONES) {
  for (const both of [false, true]) {
    test.describe(`${viewport.width}x${viewport.height}, ${both ? 'both rooms' : 'one room'}`, () => {
      test.use({ viewport })

      if (!SMALL.includes(viewport)) test('zooms and moves each picture in its own frame, and nothing else', async ({ page }) => {
        await start(page, { both, letters: 1.4, names: LONG, ring: 'on', sleepy: true })
        await change(page, BLUE, lose)
        await page.clock.runFor(135_000)
        await change(page, BLUE, { picture: 'moving', state: 'connected' })
        await page.clock.runFor(1_000)
        await page.getByTestId('room-name').first().click()
        await expect(page.getByTestId('tap-to-listen')).toHaveCount(0)
        const last = both ? 1 : 0
        await picture(page, last).evaluate(element => element.scrollIntoView({ block: 'start' }))
        const before = await places(page)
        const small = await sizes(page, last)
        const other = await sizes(page, 0)
        expect(await page.getByTestId('zoomed').count()).toBe(0)

        await pinch(page, last)
        const large = await sizes(page, last)
        expect(large.width / small.width).toBeGreaterThan(3)
        await expect(page.getByTestId('zoomed')).toHaveText(/^[34]\.\d×$/)
        // LiveKit goes by this, and night view's filter runs over all of it.
        expect(await picture(page, last).evaluate(element => element.querySelector('video')!.clientWidth) / small.width).toBeCloseTo(2, 1)
        if (both) expect(await sizes(page, 0)).toEqual(other)
        expect(await places(page)).toEqual(before)
        expect(await covered(page)).toEqual([])
        expect(await page.evaluate(() => visualViewport!.scale)).toBe(1)

        // To the edge and no further.
        await fingers(page, last, [[.2, .5], [.5, .5]])
        expect((await sizes(page, last)).left - large.left).toBeCloseTo(large.frame * .3, 0)
        for (let i = 0; i < 6; i++) await fingers(page, last, [[.1, .5], [.9, .5]])
        const edge = await sizes(page, last)
        expect(edge.left).toBeCloseTo(edge.frameLeft, 0)
        expect(await places(page)).toEqual(before)

        await doubleTap(page, last)
        await expect(page.getByTestId('zoomed')).toHaveCount(0)
        await expect.poll(async () => (await sizes(page, last)).width).toBeCloseTo(small.width, 0)
        await doubleTap(page, last)
        await expect(page.getByTestId('zoomed')).toHaveText('2.5×')
        expect(await places(page)).toEqual(before)
      })

      if (SMALL.includes(viewport)) test('goes dark, and every warning still shines', async ({ page }) => {
        await start(page, { both, letters: 1.4, names: LONG, ring: 'on' })
        await goDark(page)
        await expect(dim(page)).toContainText('The screen is kept on. Don’t lock the phone')
        const dark = await light(page)
        expect(dark.mean).toBeLessThan(8)
        expect(dark.red + dark.amber).toBe(0)

        await change(page, BLUE, lose)
        await page.clock.runFor(35_000)
        await expect(page.getByText(`No sound from ${LONG[0]} since 10:07 PM`)).toBeInViewport({ ratio: 1 })
        expect((await light(page)).red).toBeGreaterThan(3_000)
        await page.clock.runFor(100_000)
        await page.evaluate(() => (window as unknown as { takeScreenBack: () => void }).takeScreenBack())
        for (const id of both ? [BLUE, GREEN] : [BLUE]) await change(page, id, { blocked: true })
        await page.clock.runFor(4_000)
        // Everything at once.
        const stop = page.getByRole('button', { name: /^Stop .*alarm$/ })
        await expect(stop).toBeInViewport({ ratio: 1 })
        await expect(page.getByTestId('tap-to-listen')).toBeInViewport({ ratio: .99 })
        const sleepy = page.getByTestId('dim-may-sleep')
        await sleepy.scrollIntoViewIfNeeded()
        await expect(sleepy).toBeInViewport({ ratio: 1 })
        await expect(dim(page)).not.toContainText('kept on')
        await expect(page.getByTestId('dim-status')).toHaveCSS('color', 'rgb(255, 255, 255)')
        expect(await covered(page)).toEqual([])
        const lit = await light(page)
        expect(lit.red).toBeGreaterThan(3_000)
        expect(lit.amber).toBeGreaterThan(6_000)
        // One tap stops the ring, and is wanted back on a bright page.
        await stop.click()
        await expect(stop).toHaveCount(0)
        await expect(dim(page)).toHaveCount(0)
      })
    })
  }
}

test('real fingers zoom the picture and not the page', async ({ page, browserName, browser }) => {
  test.skip(browserName !== 'chromium', 'only Chromium can be sent real touches')
  void page
  const context = await browser.newContext({ viewport: PHONES[0], hasTouch: true, isMobile: true })
  const phone = await context.newPage()
  await openWatching(phone, { both: true })
  const touch = await context.newCDPSession(phone)
  const box = (await picture(phone, 1).boundingBox())!
  const [x, y] = [box.x + box.width / 2, box.y + box.height / 2]
  const send = (type: string, ...apart: number[]) => touch.send('Input.dispatchTouchEvent', { type: type as 'touchStart', touchPoints: apart.flatMap(by => [{ x: x - by, y, id: 0 }, { x: x + by, y, id: 1 }]) })
  await send('touchStart', 20)
  for (let by = 25; by <= 70; by += 5) await send('touchMove', by)
  await send('touchEnd')
  await expect(phone.getByTestId('zoomed')).toHaveCount(1)
  expect(await phone.evaluate(() => [visualViewport!.scale, document.querySelector('.watch__view')!.scrollTop])).toEqual([1, 0])
  await context.close()
})

test('one tap still makes a room larger, and another room starts without the zoom', async ({ page }) => {
  await page.setViewportSize(PHONES[0]!)
  await openWatching(page, {})
  await picture(page).click()
  await expect(page.getByRole('button', { name: 'Make Blue room smaller' })).toBeVisible()
  // Larger than its frame, it moves without any zoom.
  const before = await sizes(page)
  expect(before.width).toBeGreaterThan(before.frame * 1.3)
  await fingers(page, 0, [[.7, .5], [.5, .5]])
  expect((await sizes(page)).left).toBeLessThan(before.left - 40)
  await expect(page.getByTestId('zoomed')).toHaveCount(0)
  await pinch(page)
  await expect(page.getByTestId('zoomed')).toHaveCount(1)
  await page.getByRole('group', { name: 'Nursery' }).getByRole('button', { name: 'Green room' }).click()
  await expect(page.getByTestId('room-name')).toHaveText('Green room')
  await expect(page.getByTestId('zoomed')).toHaveCount(0)
  await page.getByRole('button', { name: 'See both rooms' }).click()
  await expect(page.getByTestId('zoomed')).toHaveCount(0)
})

/** The size in a JPEG's own header. */
const jpegSize = (bytes: Buffer): [number, number] => {
  for (let at = 2; at < bytes.length; at += 2 + bytes.readUInt16BE(at + 2)) if ([0xC0, 0xC2].includes(bytes[at + 1]!)) return [bytes.readUInt16BE(at + 7), bytes.readUInt16BE(at + 5)]
  return [0, 0]
}

test('downloads the whole picture where there is no share sheet, sends it nowhere, and claims no more', async ({ page }) => {
  await page.setViewportSize(PHONES[0]!)
  await openWatching(page, { both: true })
  await pinch(page, 1)
  const sent: string[] = []
  page.on('request', request => { if (!request.url().startsWith('blob:')) sent.push(`${request.method()} ${request.url()}`) })
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Save a picture of Green room' }).click()])
  expect(download.suggestedFilename()).toMatch(/^RiseLight-2027-01-11-22\.07\.\d\d\.jpg$/)
  expect(jpegSize(readFileSync(await download.path()))).toEqual([1280, 720])
  await expect(page.getByTestId('picture-said')).toHaveText('Sent to your downloads. Check that it’s there (the whole picture)')
  expect(sent.filter(request => !request.startsWith('GET'))).toEqual([])
  await page.clock.runFor(7_000)
  await expect(page.getByTestId('picture-said')).toHaveCount(0)
})

test('opens the iPhone’s share sheet straight from the tap, and never says saved by itself', async ({ page }) => {
  await page.setViewportSize(PHONES[0]!)
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'userAgent', { value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) CriOS/143.0' })
    const shared: unknown[] = []
    Object.assign(window, { shared, answer: null })
    Object.defineProperty(navigator, 'canShare', { value: () => true })
    Object.defineProperty(navigator, 'share', { value: async ({ files: [file] }: { files: File[] }) => {
      shared.push([file!.type, file!.size > 5_000, navigator.userActivation?.isActive ?? true])
      const answer = (window as unknown as { answer: string | null }).answer
      if (answer) throw new DOMException('', answer)
    } })
  })
  await openWatching(page, {})
  const save = page.getByRole('button', { name: 'Save a picture of Blue room' })
  const said = page.getByTestId('picture-said')
  await save.click()
  await expect(said).toHaveText('If you chose Save Image, it’s in Photos')
  expect(await page.evaluate(() => (window as unknown as { shared: unknown[] }).shared)).toEqual([['image/jpeg', true, true]])
  for (const [answer, words] of [['AbortError', 'Not saved'], ['NotAllowedError', 'Not saved. Try again']]) {
    await page.evaluate(answer => Object.assign(window, { answer }), answer)
    await page.clock.runFor(1_100)
    await save.click()
    await expect(said).toHaveText(words!)
  }
  // An old picture is never saved as if it were of now.
  await change(page, BLUE, { picture: 'frozen' })
  await expect(save).toBeDisabled()
})

test('one tap brings the page back, and a second one hits nothing under it', async ({ page }) => {
  await page.setViewportSize(PHONES[0]!)
  await start(page, { both: true })
  await goDark(page)
  const sound = (await page.getByRole('button', { name: 'Mute Blue room', exact: true }).boundingBox())!
  await page.mouse.click(sound.x + 10, sound.y + 10)
  await page.waitForTimeout(120)
  await page.mouse.click(sound.x + 10, sound.y + 10)
  await expect(dim(page)).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Mute Blue room', exact: true })).toBeVisible()
  await expect(live(page)).toHaveCount(2)
  await expect(page.getByRole('button', { name: 'More' })).toBeFocused()
  await goDark(page)
  await page.keyboard.press('Space')
  await expect(dim(page)).toHaveCount(0)
})

test('never says the screen is kept on when it isn’t', async ({ page }) => {
  await page.setViewportSize(PHONES[0]!)
  await openWatching(page, { sleepy: true })
  await goDark(page)
  await page.clock.runFor(3_000)
  await expect(page.getByTestId('dim-may-sleep')).toHaveText('This screen may turn off, and the sound with it.')
  await expect(dim(page)).not.toContainText('kept on')
})

const removed = { gone: true, state: 'error', error: 'This room was removed.', arriving: false, picture: 'none' } as const
for (const both of [false, true]) {
  test(`is never dark with a room that is gone, ${both ? 'both rooms' : 'one room'}`, async ({ page }) => {
    await page.setViewportSize(PHONES[0]!)
    await start(page, { both })
    // Muted, it is still told.
    await page.getByRole('button', { name: 'Mute Blue room', exact: true }).click()
    await goDark(page)
    await change(page, BLUE, removed)
    await expect(dim(page)).toHaveCount(0)
    await expect(page.getByText('This room was removed.')).toBeInViewport({ ratio: 1 })
    // Gone before, it can't be put in the dark.
    await page.getByRole('button', { name: 'More' }).click()
    const row = page.getByRole('button', { name: 'Dim the screen for the night' })
    await expect(row).toBeDisabled()
    await expect(page.getByText('Not now: a room here isn’t being monitored')).toBeVisible()
    await page.getByRole('button', { name: 'Done' }).click()
    if (!both) return
    await change(page, GREEN, removed)
    await expect(page.getByText('This room was removed.')).toHaveCount(2)
    await page.getByRole('button', { name: 'More' }).click()
    await expect(row).toBeDisabled()
    await expect(dim(page)).toHaveCount(0)
  })
}

test('never goes dark, not even for a moment, over a room that is gone', async ({ page }) => {
  await page.setViewportSize(PHONES[0]!)
  await start(page, { both: true })
  await change(page, BLUE, removed)
  await page.getByRole('button', { name: 'More' }).click()
  await expect(page.getByRole('button', { name: 'Dim the screen for the night' })).toBeDisabled()
  // However it is asked for.
  const dark = await page.evaluate(async () => {
    let seen = false
    new MutationObserver(() => { seen ||= Boolean(document.querySelector('.dim')) }).observe(document.body, { subtree: true, childList: true })
    const row = [...document.querySelectorAll('button')].find(button => button.textContent!.startsWith('Dim the screen'))!
    row.disabled = false
    row.click()
    await Promise.resolve()
    await new Promise(done => requestAnimationFrame(done))
    return seen
  })
  expect(dark).toBe(false)
  await expect(page.getByText('This room was removed.')).toBeInViewport({ ratio: 1 })
})

test('saves nothing from a picture whose connection is lost, though it hasn’t counted as frozen yet', async ({ page }) => {
  await page.setViewportSize(PHONES[0]!)
  // Still there while it reconnects, as in the real viewer.
  await openWatching(page, { keepsPicture: true })
  const save = page.getByRole('button', { name: 'Save a picture of Blue room' })
  await expect(save).toBeEnabled()
  for (const state of ['reconnecting', 'switching', 'offline']) {
    await change(page, BLUE, { state })
    await expect(save).toBeDisabled()
    await change(page, BLUE, { state: 'connected' })
    await expect(save).toBeEnabled()
  }
})

for (const [width, height] of [[320, 568], [375, 664], [390, 664], [568, 320], [844, 390]] as const) {
  for (const letters of [1, 1.4]) {
    for (const both of [false, true]) {
      test(`the camera button takes no height from a picture, ${width} by ${height}, ${both ? 'both rooms' : 'one room'}${letters > 1 ? ', larger letters' : ''}`, async ({ page }) => {
        await page.setViewportSize({ width, height })
        await openWatching(page, { both, letters })
        await page.clock.runFor(8_000)
        await expect(live(page)).toHaveCount(both ? 2 : 1)
        const lines = () => page.evaluate(() => [...document.querySelectorAll('.room-strip, .room-picture')].map(element => element.getBoundingClientRect().height))
        const now = await lines()
        const inLine = await page.locator('.snapshot:visible').count()
        // At the usual size of letters it fits on a phone held upright, but for the narrowest. Volume and Mute come first.
        if (letters === 1 && width < height && width >= 375) expect(inLine).toBe(both ? 2 : 1)
        await page.addStyleTag({ content: '.snapshot { display: none !important }' })
        expect(now).toEqual(await lines())
        await page.getByRole('button', { name: 'More' }).click()
        const rows = page.getByRole('dialog').getByRole('button', { name: /^Save a picture of/ })
        await expect(rows).toHaveCount((both ? 2 : 1) - inLine)
        if (!await rows.count()) return
        const [download] = await Promise.all([page.waitForEvent('download'), rows.last().click()])
        expect(jpegSize(readFileSync(await download.path()))).toEqual([1280, 720])
        await expect(page.getByTestId('picture-said')).toBeVisible()
      })
    }
  }
}

/** As narrow a phone as still has the camera button beside "Live", whatever the width of this computer's letters: longer words don't fit beside it. */
const tight = async (page: Page): Promise<void> => {
  // "Change" may become a sign on the way there, so more than one step.
  for (let step = 0; step < 4; step++) {
    const spare = await page.locator('.room-strip').first().evaluate(strip => {
      const camera = strip.querySelector<HTMLElement>('.snapshot')!
      const title = strip.querySelector('.room-strip__title')!
      // A little more than the least the name keeps before the buttons leave its line.
      return title.getBoundingClientRect().width - (camera.offsetWidth ? 0 : 52) - parseFloat(getComputedStyle(title).flexBasis) - 6
    })
    await page.setViewportSize({ width: Math.round(page.viewportSize()!.width - spare), height: 664 })
    await page.clock.runFor(8_000)
  }
  await expect(page.locator('.snapshot').first()).toBeVisible()
}

for (const [why, away, back] of [
  ['longer words need its place', { state: 'offline' }, { state: 'connected' }],
  ['there is no picture', { picture: 'none' }, { picture: 'moving' }]
] as const) {
  test(`the camera button moves no other button as it leaves and returns, and hands on the keyboard: ${why}`, async ({ page }) => {
    await page.setViewportSize(PHONES[0]!)
    await openWatching(page, { both: true, keepsPicture: true, names: ['Blue room', 'Green room', 'Guest room'] })
    await tight(page)
    const save = page.getByRole('button', { name: 'Save a picture of Blue room' })
    const pick = page.locator('.room-tile__pick').first()
    await expect(save).toBeVisible()
    // Against its strip and the mute switch: a warning at the top moves the whole page down.
    const where = () => pick.evaluate(element => {
      const { x, y, width, height } = element.getBoundingClientRect(), strip = element.closest('.room-strip')!.getBoundingClientRect()
      return { x: x - element.closest('.room-strip')!.querySelector('.room-strip__mute')!.getBoundingClientRect().x, y: y - strip.y, width, height }
    })
    const place = await where()
    const same = async () => {
      const now = await where()
      for (const side of ['x', 'y', 'width', 'height'] as const) expect(Math.abs(now[side] - place[side]), side).toBeLessThan(1)
    }
    await save.focus()
    await change(page, BLUE, away)
    // Long enough to be said.
    await page.clock.runFor(7_000)
    await expect(save).toBeHidden()
    await same()
    // Where it can be found now, and where a key pressed just then does no harm.
    await expect(page.getByRole('button', { name: 'More' })).toBeFocused()
    await change(page, BLUE, back)
    await page.clock.runFor(8_000)
    await expect(save).toBeVisible()
    await same()
  })
}

test('the camera button hands on the keyboard when its room is removed', async ({ page }) => {
  await page.setViewportSize(PHONES[0]!)
  await openWatching(page, { both: true })
  await page.getByRole('button', { name: 'Save a picture of Blue room' }).focus()
  await change(page, BLUE, removed)
  await expect(page.getByText('This room was removed.')).toBeVisible()
  await expect(page.getByRole('button', { name: 'More' })).toBeFocused()
})

test('the camera button keeps the keyboard while it is only measured again', async ({ page }) => {
  await page.setViewportSize({ width: 480, height: 664 })
  await openWatching(page, { both: true, names: ['Blue room', 'Green room', 'Guest room'] })
  const save = page.getByRole('button', { name: 'Save a picture of Blue room' })
  await save.focus()
  await page.setViewportSize({ width: 520, height: 664 })
  await page.waitForTimeout(300)
  await expect(save).toBeFocused()
})

for (const returns of [false, true]) {
  test(`the rows of ••• stay where they are while it is open, as a camera button ${returns ? 'gets its place back' : 'loses its place'}`, async ({ page }) => {
    await page.setViewportSize(PHONES[0]!)
    await openWatching(page, { both: true, keepsPicture: true, names: ['Blue room', 'Green room', 'Guest room'] })
    await tight(page)
    const camera = page.locator('.snapshot').first()
    const rows = page.getByRole('dialog').getByRole('button', { name: 'Save a picture of Blue room' })
    // Against the first: a warning at the top moves the whole sheet down.
    const places = () => page.getByRole('dialog').locator('.more__row').evaluateAll(all => all.map(row => [row.textContent, row.getBoundingClientRect().top - all[0]!.getBoundingClientRect().top]))
    if (returns) {
      await change(page, BLUE, { state: 'offline' })
      await expect(camera).toBeHidden()
    }
    await page.getByRole('button', { name: 'More' }).click()
    await expect(rows).toHaveCount(returns ? 1 : 0)
    const before = await places()
    if (returns) {
      await expect(rows).toBeDisabled()
      await change(page, BLUE, { state: 'connected' })
      await page.clock.runFor(8_000)
      await expect(camera).toBeVisible()
      expect(await places()).toEqual(before)
      await expect(rows).toBeEnabled()
    } else {
      await change(page, BLUE, { state: 'offline' })
      await expect(camera).toBeHidden()
      expect(await places()).toEqual(before)
      // From the next time on.
      await page.getByRole('button', { name: 'Done' }).click()
      await page.getByRole('button', { name: 'More' }).click()
      await expect(rows).toHaveCount(1)
    }
  })
}

test('a zoomed or enlarged picture asks for no more than usual in the dark', async ({ page }) => {
  await page.setViewportSize(PHONES[0]!)
  await start(page, { both: true })
  // What LiveKit goes by.
  const asked = (at: number) => page.locator('video').nth(at).evaluate(video => video.clientWidth)
  const usual = await asked(1)
  await pinch(page, 1)
  const zoomed = await sizes(page, 1)
  expect(await asked(1)).toBeGreaterThan(usual * 1.9)
  await goDark(page)
  await expect.poll(() => asked(1)).toBeLessThanOrEqual(usual + 1)
  await page.getByTestId('dim').click()
  await expect(dim(page)).toHaveCount(0)
  // As it was left.
  expect(await asked(1)).toBeGreaterThan(usual * 1.9)
  expect((await sizes(page, 1)).left).toBeCloseTo(zoomed.left, 0)
  await page.getByRole('group', { name: 'Nursery' }).getByRole('button', { name: 'Blue room' }).click()
  await picture(page).click()
  await expect(page.getByRole('button', { name: 'Make Blue room smaller' })).toBeVisible()
  expect(await asked(0)).toBeGreaterThan(400)
  await goDark(page)
  await expect.poll(() => asked(0)).toBeLessThanOrEqual(390)
})
