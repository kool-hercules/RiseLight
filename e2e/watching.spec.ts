import { expect, test, type Page } from './fixtures'
import { loudness } from './silence'
import { BLUE, change, GREEN, openWatching, type Scene } from './watching/open'

// The real watching page in every state a parent can meet (see watching/viewer.ts
// for what stands in), on phones upright and on their side, also small ones, with
// larger letters and long names. Nothing that says a loss may go unheard is ever
// covered, cut off or out of sight.

const PHONES = [
  // What Safari leaves of an iPhone 390 points wide.
  { width: 390, height: 664 }, { width: 320, height: 568 },
  // On its side: Safari beside the notch, Chrome with its bars at one side and the foot, and a small one.
  { width: 770, height: 340 }, { width: 670, height: 335 }, { width: 568, height: 320 },
  // And one as an app of its own, with nothing of the browser around it.
  { width: 667, height: 375 }
]
const GUEST = `${BLUE.slice(0, -1)}3`
const LONG = ['Maximiliana-Alexandrina Montgomeryshire', 'Bartholomew Christopherson-Featherstone']

/** Everything a parent must not miss, whenever it is on the page. */
const VITAL = '.room-alarm, .room-alarm__stop, .room-alarm__unable, .monitor-audio-notice, [data-testid=room-alert], .room-tile__stop, [data-testid=ring-line], [data-testid=ring-news], [data-testid=screen-may-sleep], [data-testid=tap-to-listen]'

/** What of it can't be read, and why. */
const hidden = (page: Page, vital = VITAL): Promise<string[]> => page.evaluate(vital => {
  // What takes the first touch can be seen through.
  const glass = document.querySelector<HTMLElement>('[data-testid=first-touch]')
  if (glass) glass.style.pointerEvents = 'none'
  const found = [...document.querySelectorAll(vital)].flatMap(element => {
  const box = element.getBoundingClientRect()
  if (!box.width || !box.height) return []
  const name = element.textContent!.trim().replace(/\s+/g, ' ')
  if (box.top < -1 || box.left < -1 || box.bottom > innerHeight + 1 || box.right > innerWidth + 1) return [`out of sight: ${name}`]
  const words = document.createRange()
  words.selectNodeContents(element)
  return [...words.getClientRects()].some(({ left, right, top, bottom, width, height }) => width > 2 && height > 2 &&
    [[left + 2, top + 2], [right - 2, bottom - 2], [(left + right) / 2, (top + bottom) / 2]].some(([x, y]) => {
      const there = document.elementFromPoint(x!, y!)
      return !there || !(element.contains(there) || there.contains(element))
    })) ? [`covered: ${name}`] : []
  })
  if (glass) glass.style.pointerEvents = ''
  return found
}, vital)
/** Warnings squeezed until their words stand under each other. */
const squeezed = (page: Page): Promise<string[]> => page.evaluate(() => [...document.querySelectorAll('.room-alarm p, [data-testid=room-alert] p')].flatMap(element => {
  const lines = Math.round(element.getBoundingClientRect().height / parseFloat(getComputedStyle(element).lineHeight))
  return lines > 6 ? [`${lines} lines: ${element.textContent!.trim()}`] : []
}))
const seen = async (page: Page, ...texts: (string | RegExp)[]): Promise<void> => {
  for (const text of texts) await expect(page.getByText(text).first()).toBeInViewport({ ratio: 1 })
  expect(await hidden(page)).toEqual([])
  expect(await squeezed(page)).toEqual([])
}
const live = (page: Page) => page.getByText('Live', { exact: true })
const lose = { state: 'reconnecting', arriving: false }

test.use({ hasTouch: true })

for (const viewport of PHONES) {
  for (const letters of [1, 1.4]) {
    for (const both of [false, true]) {
      const what = `${viewport.width}x${viewport.height}, ${both ? 'both rooms' : 'one room'}${letters > 1 ? ', larger letters and long names' : ''}`
      const scene: Scene = { both, letters, names: letters > 1 ? LONG : undefined }
      const name = scene.names?.[0] ?? 'Blue room'
      test.describe(what, () => {
        test.use({ viewport })

        test('says what a parent has to know before the night', async ({ page }) => {
          await openWatching(page, { ...scene, news: true, sleepy: true, facts: { [BLUE]: { blocked: true }, [GREEN]: { blocked: true } } })
          await seen(page, 'Start listening', 'New: a lost sound no longer rings by itself', 'Ring off. No alert while the phone is locked')
          // On its side the one tap that fixes both says both, and nothing else asks for it.
          const sideways = viewport.width > viewport.height
          await expect(page.getByText(/^This screen may turn off/).filter({ visible: true })).toHaveText(sideways ? 'This screen may turn off.' : 'This screen may turn off, and the sound with it.')
          // One place says it, and no room has a switch yet.
          await expect(page.getByText(/start listening|tap to (listen|hear)/i).filter({ visible: true })).toHaveCount(1)
          await expect(page.getByRole('button', { name: /mute/i })).toHaveCount(0)
          await expect(live(page)).toHaveCount(0)
          await expect(page.getByText('Picture only, no sound yet')).toHaveCount(both ? 2 : 1)
          // A tap anywhere will do.
          const { x, y } = (await page.getByTestId('room-name').first().boundingBox())!
          await page.touchscreen.tap(x + 5, y + 5)
          await expect(live(page)).toHaveCount(both ? 2 : 1)
          await expect(page.getByTestId('tap-to-listen')).toHaveCount(0)
          await expect(page.getByTestId('first-touch')).toHaveCount(0)
          await seen(page, 'This screen may turn off, and the sound with it.')
          await page.getByTestId('ring-news').click()
          await expect(page.getByRole('dialog', { name: 'If the sound is lost' })).toContainText('can’t warn you while the phone is locked')
          await page.getByRole('button', { name: 'Done' }).click()
          await expect(page.getByTestId('ring-news')).toHaveCount(0)
          await seen(page, 'Ring off. No alert while the phone is locked')
        })

        for (const ring of ['off', 'on'] as const) {
          test(`shows a loss from its first second, with the ring ${ring}`, async ({ page, browserName }) => {
            // A round of the ring takes a while, and sounds the same at every size.
            const listens = viewport === PHONES[0] && letters === 1
            // Real time it can't do without: Playwright's clock waits for the browser after each of the page's
            // 1,500 or so timers, slowest in WebKit, and a ring that is on is heard out before and after Stop.
            if (listens && both && (ring === 'on' || browserName === 'webkit')) test.setTimeout(60_000)
            await openWatching(page, { ...scene, ring })
            await page.getByTestId('room-name').first().click()
            await page.getByTestId('room-name').first().click()
            await page.clock.runFor(4_000)
            await expect(live(page)).toHaveCount(both ? 2 : 1)
            await change(page, BLUE, lose)
            await page.clock.runFor(1_000)
            await seen(page, `No sound from ${name}`)
            await expect(live(page)).toHaveCount(both ? 1 : 0)
            await page.clock.runFor(31_000)
            await seen(page, `No sound from ${name} since 10:07 PM`, /Sound was lost once/)
            const stop = page.getByRole('button', { name: /^Stop .*alarm$/ })
            await expect(stop).toHaveCount(0)
            // Whatever is open, the warning stays above it.
            for (const open of ['More', /^(Ring off|Rings after)/]) {
              await page.getByRole('button', { name: open }).click()
              await expect(page.getByRole('dialog')).toBeVisible()
              expect(await hidden(page, '.room-alarm, [data-testid=room-alert]')).toEqual([])
              await page.getByRole('button', { name: 'Done' }).click()
            }
            await page.clock.runFor(100_000)
            await seen(page, `No sound from ${name} since 10:07 PM`)
            await expect(stop).toHaveCount(ring === 'on' ? 1 : 0)
            if (ring === 'off') {
              if (listens) expect(await loudness(page)).toBe(0)
            } else {
              if (listens) expect(await loudness(page)).toBeGreaterThan(.1)
              await expect(stop).toBeInViewport({ ratio: 1 })
              await stop.click()
              await expect(stop).toHaveCount(0)
              // What was played just before Stop is still in the meter at first.
              if (listens) await expect.poll(() => loudness(page), { intervals: [0], timeout: 10_000 }).toBe(0)
              await seen(page, `No sound from ${name} since 10:07 PM`)
            }
            await change(page, BLUE, { state: 'connected', arriving: true })
            await page.clock.runFor(3_000)
            await expect(live(page)).toHaveCount(both ? 2 : 1)
            await seen(page, /sound is back/i)
          })
        }

        // The worst moment: everything is lost, the browser holds the sound back, and the screen may turn off.
        test('shows every loss and how to stop the ring, also while it asks for a tap', async ({ page }) => {
          await openWatching(page, { ...scene, ring: 'on', sleepy: true })
          await page.getByTestId('room-name').first().click()
          await page.clock.runFor(4_000)
          await expect(live(page)).toHaveCount(both ? 2 : 1)
          const rooms = both ? [BLUE, GREEN] : [BLUE]
          const names = (scene.names ?? ['Blue room', 'Green room']).slice(0, rooms.length)
          for (const id of rooms) await change(page, id, { ...lose, blocked: true })
          await page.clock.runFor(1_000)
          await seen(page, /^Start listening/, ...names.map(name => `No sound from ${name}`))
          await expect(page.getByTestId('listening')).toHaveCount(0)
          await page.clock.runFor(33_000)
          await seen(page, /^Start listening/, ...names.map(name => `No sound from ${name} since 10:07 PM`))
          await page.clock.runFor(100_000)
          const stop = page.getByRole('button', { name: /^Stop .*alarm$/ })
          await expect(stop).toHaveCount(rooms.length)
          for (const button of await stop.all()) await expect(button).toBeInViewport({ ratio: 1 })
          await seen(page, /^Start listening/, ...names.map(name => `No sound from ${name} since 10:07 PM`))
        })

        // Only where it is tight, as it takes a while.
        if (letters > 1) for (const ring of ['off', 'on'] as const) {
          test(`keeps every warning in sight once all sound is lost and the screen may turn off, with the ring ${ring}`, async ({ page }) => {
            // With the news about the ring the most lines there are.
            await openWatching(page, { ...scene, ...(ring === 'on' ? { ring } : { news: true }), sleepy: true })
            await page.getByTestId('room-name').first().click()
            await page.clock.runFor(4_000)
            await expect(live(page)).toHaveCount(both ? 2 : 1)
            for (const id of both ? [BLUE, GREEN] : [BLUE]) await change(page, id, lose)
            const names = LONG.slice(0, both ? 2 : 1)
            for (const seconds of [35, 100]) {
              await page.clock.runFor(seconds * 1_000)
              await seen(page, ...names.map(name => `No sound from ${name} since 10:07 PM`), 'This screen may turn off, and the sound with it.',
                ring === 'on' ? 'Rings after 2 min, only while this page is open' : 'Ring off. No alert while the phone is locked', /Sound was lost once|Sound was lost 2 times/, ...(ring === 'off' ? ['New: a lost sound no longer rings by itself'] : []))
            }
          })
        }

        test('says that a room is muted, and never that a room that is off is live', async ({ page }) => {
          await openWatching(page, scene)
          await page.getByRole('button', { name: `Mute ${name}`, exact: true }).click()
          await expect(page.getByRole('button', { name: `Muted. Unmute ${name}` })).toBeInViewport({ ratio: 1 })
          await expect(live(page)).toHaveCount(both ? 1 : 0)
          // Muted, it is still watched.
          await change(page, BLUE, lose)
          await page.clock.runFor(35_000)
          await seen(page, `No sound from ${name} since 10:07 PM`)
          await change(page, BLUE, { state: 'connected', arriving: true })
          await page.clock.runFor(3_000)
          await page.getByRole('button', { name: `Muted. Unmute ${name}` }).click()
          await expect(live(page)).toHaveCount(both ? 2 : 1)

          const off = scene.names?.[1] ?? 'Green room'
          await page.route('**/nurseries', route => route.fulfill({ json: {
            familyName: '', homeNurseryId: BLUE, canManage: true,
            nurseries: [{ id: BLUE, displayName: name, online: true, capture: 'ready' }, { id: GREEN, displayName: off, online: false, capture: null }]
          } }))
          await page.reload()
          await change(page, GREEN, { arriving: false, picture: 'none' })
          if (!both) await page.getByRole('group', { name: 'Nursery' }).getByRole('button', { name: off }).click()
          await page.clock.runFor(35_000)
          await expect(page.getByText(`${off} is off`)).toBeAttached()
          await expect(live(page)).toHaveCount(both ? 1 : 0)
          expect(await hidden(page)).toEqual([])
        })
      })
    }
  }
}

// A phone's browser that reloads the page at night plays nothing before a tap, and the connection may drop then.
for (const both of [false, true]) {
  test.describe(`a loss before the first tap, ${both ? 'both rooms' : 'one room'}`, () => {
    const RED = /^(No sound|Nothing heard) from Blue room since 10:0[78] PM$/
    const red = (page: Page) => page.getByText(RED)
    const tapToListen = (page: Page) => page.getByTestId('tap-to-listen')
    const stop = (page: Page) => page.getByRole('button', { name: /^Stop .*alarm$/ })
    const losses = (page: Page) => page.evaluate(() => (JSON.parse(localStorage.getItem('riselight.monitor.soundLosses') ?? '[]') as { kind: string; from: number; until: number | null }[]).filter(({ kind }) => kind === 'lost'))
    const now = (page: Page) => page.evaluate(() => Date.now())
    const open = (page: Page) => openWatching(page, { both, ring: 'on', facts: { [BLUE]: { blocked: true }, [GREEN]: { blocked: true } } })
    /** The states a viewer goes through while it can't get back. */
    const drop = async (page: Page, seconds: number): Promise<void> => {
      for (let left = seconds; left > 0; left -= 5) {
        for (const [state, ms] of [['reconnecting', 2_000], ['connecting', 1_000], ['offline', 2_000]] as const) {
          await change(page, BLUE, { state, arriving: false })
          await page.clock.runFor(ms)
        }
      }
    }
    const back = async (page: Page): Promise<void> => {
      await change(page, BLUE, { state: 'connected', arriving: true })
      await page.clock.runFor(3_000)
    }

    for (const viewport of [PHONES[0]!, PHONES[1]!, PHONES[4]!]) {
      test(`never tapped: says it at 30 s next to Start listening, and promises no ring, ${viewport.width}x${viewport.height}`, async ({ page }) => {
        await page.setViewportSize(viewport)
        await open(page)
        const lostAt = await now(page)
        await drop(page, 25)
        await expect(red(page)).toHaveCount(0)
        await expect(page.getByText(/^No sound from Blue room/)).toHaveCount(0)
        await drop(page, 10)
        await seen(page, RED, /^Start listening/, /You hear nothing until you tap, and the alarm can’t ring/, 'No ring until you tap this page')
        await expect(page.getByText(/^Rings after/)).toHaveCount(0)
        await drop(page, 100)
        // Now it is due, so the tap is no longer only for listening.
        await seen(page, RED, /^Start listening/, /You hear nothing until you tap\. The alarm will then sound/, 'No ring until you tap this page')
        await expect(page.getByText(/alarm can’t ring/)).toHaveCount(0)
        await expect(stop(page)).toHaveCount(0)
        expect(await loudness(page)).toBe(0)
        // The page's clock also runs with the real one, so by how much depends on the machine.
        const backAt = await now(page)
        await back(page)
        const heardBy = await now(page)
        await expect(page.getByText(/alarm will then sound/)).toHaveCount(0)
        await expect(red(page)).toHaveCount(0)
        const [loss, ...more] = await losses(page)
        expect(more).toEqual([])
        expect(Math.abs(loss!.from - lostAt)).toBeLessThan(1_500)
        expect(backAt - lostAt).toBeGreaterThanOrEqual(135_000)
        expect(loss!.until!).toBeGreaterThan(backAt - 1_500)
        expect(loss!.until!).toBeLessThanOrEqual(heardBy)
      })
    }

    for (const tapAt of [0, 10, 150]) {
      test(`${tapAt ? `tapped ${tapAt} s into it` : 'tapped before it'}: rings 2 minutes after the loss`, async ({ page }) => {
        await page.setViewportSize(PHONES[0]!)
        await open(page)
        const tap = async () => {
          await expect(page.getByText(/alarm will then sound/)).toHaveCount(tapAt > 120 ? 1 : 0)
          await tapToListen(page).click()
          await expect(tapToListen(page)).toHaveCount(0)
        }
        if (!tapAt) await tap()
        await page.clock.runFor(3_000)
        if (tapAt) {
          await drop(page, tapAt)
          await tap()
        }
        await drop(page, Math.max(0, 35 - tapAt))
        await seen(page, RED, 'Rings after 2 min, only while this page is open')
        await drop(page, Math.max(0, 115 - Math.max(35, tapAt)))
        if (tapAt < 115) await expect(stop(page)).toHaveCount(0)
        await drop(page, 10)
        await expect(stop(page)).toHaveCount(1)
        await expect.poll(() => loudness(page)).toBeGreaterThan(.1)
        await seen(page, RED)
        await back(page)
        await expect(stop(page)).toHaveCount(0)
        await expect.poll(() => loudness(page)).toBe(0)
        expect(await losses(page)).toHaveLength(1)
      })
    }

    test('never tapped, still connected but the sound stops: the same message, and no ring', async ({ page }) => {
      await page.setViewportSize(PHONES[0]!)
      await open(page)
      await change(page, BLUE, { arriving: false })
      await page.clock.runFor(35_000)
      await seen(page, RED, /^Start listening/, 'No ring until you tap this page')
      await page.clock.runFor(100_000)
      await seen(page, RED, /^Start listening/)
      await expect(stop(page)).toHaveCount(0)
      expect(await loudness(page)).toBe(0)
      expect(await losses(page)).toHaveLength(1)
    })

    if (!both) test('never received, with its iPad off: a short reconnect shows nothing, 30 s without a connection do', async ({ page }) => {
      await page.setViewportSize(PHONES[0]!)
      await openWatching(page, { off: [BLUE], ring: 'on', facts: { [BLUE]: { arriving: false, picture: 'none' } } })
      await page.clock.runFor(60_000)
      const nothing = async (): Promise<void> => {
        await expect(page.locator('.room-alarm, .room-alarm__frame')).toHaveCount(0)
        await expect(red(page)).toHaveCount(0)
      }
      await nothing()
      for (let i = 0; i < 2; i++) {
        await drop(page, 25)
        await nothing()
        await change(page, BLUE, { state: 'connected' })
        await page.clock.runFor(3_000)
        await nothing()
      }
      await drop(page, 35)
      // Nothing was heard since the page was opened, not only since the connection is gone.
      await seen(page, 'Nothing heard from Blue room since 10:07 PM')
      await change(page, BLUE, { state: 'connected' })
      await page.clock.runFor(1_000)
      await nothing()
    })

    test('never received at all: says so after 30 s and after minutes, and promises no ring', async ({ page }) => {
      await page.setViewportSize(PHONES[0]!)
      await openWatching(page, { both, ring: 'on', facts: { [BLUE]: { state: 'connecting', arriving: false, picture: 'none' } } })
      await page.getByTestId('room-name').first().click()
      await drop(page, 35)
      await seen(page, /^Nothing heard from Blue room since/, /^No ring for Blue room until its sound comes/)
      await drop(page, 150)
      await seen(page, /^Nothing heard from Blue room since/, /^No ring for Blue room until its sound comes/)
      await expect(live(page)).toHaveCount(both ? 1 : 0)
      await expect(stop(page)).toHaveCount(0)
      expect(await losses(page)).toEqual([])
    })
  })
}

for (const viewport of PHONES) for (const both of [false, true]) for (const letters of [1, 1.4]) {
  test(`without LiveKit: says where watching works, and never looks like a quiet room, ${viewport.width}x${viewport.height}, ${both ? 'both rooms' : 'one room'}${letters > 1 ? ', larger letters' : ''}`, async ({ page }) => {
    await page.setViewportSize(viewport)
    const out = { homeOnly: true, state: 'away', arriving: false, picture: 'none' } as const
    await openWatching(page, { both, letters, ring: 'on', facts: { [BLUE]: { ...out, outOfReach: 'away' }, [GREEN]: { ...out, outOfReach: 'full' } } })
    await page.clock.runFor(200_000)
    for (const words of ['Can’t reach the iPad in Blue room', 'Watching works when this phone is on the same Wi-Fi. A guest network doesn’t count.', ...(both ? ['Two phones are already watching Green room'] : [])]) {
      await page.getByText(words).filter({ visible: true }).first().scrollIntoViewIfNeeded()
      // Scrolling stops at whole pixels, up to one short of the last line's end.
      await expect(page.getByText(words).filter({ visible: true }).first()).toBeInViewport({ ratio: .97 })
    }
    await expect(page.getByText('Not monitoring').filter({ visible: true }).first()).toBeVisible()
    await expect(live(page)).toHaveCount(0)
    await expect(page.locator('.room-alarm, [data-testid=room-alert]')).toHaveCount(0)
    expect(await loudness(page)).toBe(0)
    await page.getByRole('button', { name: /^Try (again|Blue room again)$/ }).first().click()
    await page.clock.runFor(3_000)
    await expect(live(page).first()).toBeVisible()
  })
}

test('nothing lies over a picture, one room or two', async ({ page }) => {
  await page.setViewportSize(PHONES[0]!)
  for (const both of [false, true]) {
    await page.unrouteAll()
    await openWatching(page, {})
    if (both) await page.getByRole('button', { name: 'See both rooms' }).click()
    await expect(page.locator('video')).toHaveCount(both ? 2 : 1)
    const covered = await page.locator('video').evaluateAll(videos => videos.flatMap(video => {
      const box = video.getBoundingClientRect()
      return [.05, .5, .95].flatMap(x => [.05, .5, .95].map(y => document.elementFromPoint(box.left + box.width * x, box.top + box.height * y)))
        .filter(there => !there?.closest('.room-picture__tap')).map(there => there?.className)
    }))
    expect(covered).toEqual([])
    // As wide as the phone, or nearly: above two rooms, the line that says Listening takes a little of the height.
    for (const video of await page.locator('video').all()) expect((await video.boundingBox())!.width).toBeGreaterThan(both ? 365 : 385)
    await expect.poll(() => page.locator('video').first().evaluate(video => (video as HTMLVideoElement).videoWidth)).toBe(1280)
  }
})

for (const viewport of PHONES.filter(({ width, height }) => width > height)) {
  for (const both of [false, true]) {
    test(`on its side the pictures come first, ${viewport.width}x${viewport.height}, ${both ? 'both rooms' : 'one room'}`, async ({ page }) => {
      await page.setViewportSize(viewport)
      for (const tap of [false, true]) {
        await page.unrouteAll()
        await openWatching(page, { both, names: ['Blue room', 'Green room', 'Guest room'], sleepy: tap, facts: { [BLUE]: { blocked: tap }, [GREEN]: { blocked: tap } } })
        await expect(page.getByTestId('tap-to-listen')).toHaveCount(tap ? 1 : 0)
        await expect(page.locator('video')).toHaveCount(both ? 2 : 1)
        // What takes the first touch can be seen through.
        const glass = await page.addStyleTag({ content: '[data-testid=first-touch] { pointer-events: none }' })
        const pictures = await page.locator('video').evaluateAll(videos => videos.map(video => {
          const { left, right, top, bottom, width, height } = video.getBoundingClientRect()
          const free = [.05, .5, .95].every(x => [.05, .5, .95].every(y => document.elementFromPoint(left + width * x, top + height * y)?.closest('.room-picture__tap')))
          return { free, inside: left >= -1 && top >= -1 && right <= innerWidth + 1 && bottom <= innerHeight + 1, share: width / innerWidth }
        }))
        await glass.evaluate(style => (style as HTMLElement).remove())
        // Two take nearly the whole width between them, one all that its words leave.
        for (const picture of pictures) {
          expect(picture).toMatchObject({ free: true, inside: true })
          expect(picture.share).toBeGreaterThan(both ? .44 : .64)
        }
        expect(await hidden(page)).toEqual([])
      }
    })
  }
}

for (const viewport of PHONES) {
  test(`three rooms with larger letters: each name, state and sound can be read, ${viewport.width}x${viewport.height}`, async ({ page }) => {
    await page.setViewportSize(viewport)
    await openWatching(page, { both: true, letters: 1.4, ring: 'on', names: ['Blue room', 'Green room', 'Guest room'] })
    const lines = (): Promise<string[]> => page.locator('.room-strip').evaluateAll(strips => strips.flatMap(strip => {
      const wrong: string[] = []
      const name = strip.querySelector<HTMLElement>('.room-strip__name')!
      if (name.scrollWidth > name.clientWidth) wrong.push(`cut: ${name.textContent}`)
      const status = strip.querySelector<HTMLElement>('.room-strip__status')!
      if (status.offsetHeight > parseFloat(getComputedStyle(status).lineHeight) * 1.5) wrong.push(`in pieces: ${status.textContent}`)
      const box = strip.getBoundingClientRect()
      for (const button of strip.querySelectorAll('button, label')) {
        // Left out where it doesn't fit; ••• has it then, as is checked below.
        if (button.matches('.snapshot') && button.getClientRects().length === 0) continue
        const { left, right } = button.getBoundingClientRect()
        if (left < box.left || right > box.right) wrong.push(`over the edge: ${button.textContent}`)
      }
      return wrong
    }))
    await expect(page.locator('.room-strip')).toHaveCount(2)
    expect(await lines()).toEqual([])
    const cameras = page.locator('.room-strip .snapshot')
    await expect(cameras).toHaveCount(2)
    const leftOut = await cameras.evaluateAll(all => all.filter(camera => camera.getClientRects().length === 0).map(camera => camera.getAttribute('aria-label')))
    await page.getByRole('button', { name: 'More' }).click()
    await expect(page.getByRole('dialog').getByRole('button', { name: /^Save a picture of/ })).toHaveText(leftOut as string[])
    await page.getByRole('button', { name: 'Done' }).click()
    await page.getByTestId('room-name').first().click()
    await page.clock.runFor(4_000)
    for (const id of [BLUE, GREEN]) await change(page, id, lose)
    await page.clock.runFor(135_000)
    expect(await lines()).toEqual([])
    await seen(page, 'No sound from Blue room since 10:07 PM', 'No sound from Green room since 10:07 PM')
    await expect(page.getByRole('button', { name: /^Stop .*alarm$/ })).toHaveCount(2)
  })
}

for (const viewport of PHONES) {
  for (const letters of [1, 1.4]) {
    test(`a lost room while the others may ask first, ${viewport.width}x${viewport.height}${letters > 1 ? ', larger letters' : ''}`, async ({ page }) => {
      await page.setViewportSize(viewport)
      await openWatching(page, { letters, ring: 'on', sleepy: true, names: ['Blue room', 'Green room', 'Guest room'], unsure: [GREEN, GUEST] })
      await page.getByTestId('room-name').first().click()
      await page.clock.runFor(4_000)
      const others = page.locator('.nursery-switcher__status')
      await expect(others).toHaveText(['May ask first', 'May ask first'])
      await change(page, BLUE, lose)
      await page.clock.runFor(35_000)
      await seen(page, 'No sound from Blue room since 10:07 PM')
      await expect(others).toHaveText(['May ask first', 'May ask first'])
      await page.clock.runFor(100_000)
      const stop = page.getByRole('button', { name: /^Stop .*alarm$/ })
      await expect(stop).toBeInViewport({ ratio: 1 })
      await seen(page, 'No sound from Blue room since 10:07 PM')
      // The way to another room is still there.
      await stop.click()
      await page.getByRole('group', { name: 'Nursery' }).getByRole('button', { name: /^Green room/ }).click()
      await expect(page.getByTestId('room-name').first()).toHaveText('Green room')
      // On to one that may ask first itself: a loss there is told the same way.
      await page.clock.runFor(4_000)
      await expect(live(page)).toHaveCount(1)
      await change(page, GREEN, lose)
      await page.clock.runFor(35_000)
      await seen(page, /^No sound from Green room since/)
    })
  }
}

test('one tap turns on the sound and keeps the screen on', async ({ page }) => {
  await page.setViewportSize({ width: 670, height: 335 })
  await openWatching(page, { both: true, sleepy: 'until-tap', facts: { [BLUE]: { blocked: true }, [GREEN]: { blocked: true } } })
  await seen(page, 'Start listening', 'This screen may turn off.')
  await page.getByTestId('tap-to-listen').click()
  await page.clock.runFor(3_000)
  await expect(live(page)).toHaveCount(2)
  await expect(page.getByText(/^This screen may turn off/)).toHaveCount(0)
})

test('never says Listening for a room opened again until it is heard again', async ({ page }) => {
  await page.setViewportSize(PHONES[0]!)
  await openWatching(page, {})
  await page.clock.runFor(4_000)
  const on = page.getByTestId('listening')
  await expect(on).toBeVisible()
  await page.getByRole('button', { name: 'See both rooms' }).click()
  await page.clock.runFor(2_000)
  await change(page, BLUE, { state: 'connecting', arriving: false, picture: 'none' })
  await page.getByRole('group', { name: 'Nursery' }).getByRole('button', { name: 'Blue room' }).click()
  for (const state of ['connecting', 'offline', 'reconnecting', 'connected']) {
    await change(page, BLUE, { state })
    await page.clock.runFor(1_500)
    await expect(on).toHaveCount(0)
    await expect(live(page)).toHaveCount(0)
  }
  await change(page, BLUE, { arriving: true, picture: 'moving' })
  await page.clock.runFor(3_000)
  await expect(on).toBeVisible()
})

test('keeps the keyboard in an open sheet, and gives it back to what opened it', async ({ page }) => {
  await page.setViewportSize(PHONES[0]!)
  await openWatching(page, {})
  const inSheet = () => page.evaluate(() => Boolean(document.activeElement?.closest('[role=dialog]')))
  const more = page.getByRole('button', { name: 'More' })
  const line = page.getByTestId('ring-line')
  for (const opener of [more, line]) {
    await opener.click()
    for (let i = 0; i < 16; i++) { await page.keyboard.press(i % 5 ? 'Tab' : 'Shift+Tab'); expect(await inSheet()).toBe(true) }
    await page.keyboard.press('Escape')
    await page.clock.runFor(100)
    await expect(opener).toBeFocused()
  }
  // One sheet out of another: back to what opened the first.
  await more.click()
  await page.getByRole('button', { name: /^If the sound is lost/ }).click()
  await page.getByRole('button', { name: 'Done' }).click()
  await page.clock.runFor(100)
  await expect(more).toBeFocused()
})
