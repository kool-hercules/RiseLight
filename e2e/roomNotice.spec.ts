import { readFileSync } from 'node:fs'
import type { Page } from '@playwright/test'
import { expect, test } from './fixtures'

// The iPad's own listening and looking in real browsers, with sound and pictures made here.
// The rules themselves: tests/roomNoticeSound.test.ts and tests/roomNoticeMotion.test.ts.

interface Own {
  heard: { notices: string[]; states: { hears: boolean | null; sees: boolean | 'dark' | null }[]; speakers: number }
  room: { crying: boolean; moving: boolean; dark: boolean; frozen: boolean; watched: boolean }
  start(): Promise<void>
  stop(): void
  playItself(id: string, gain: number): Promise<number[]>
  sounds: string[]
}

const open = async (page: Page): Promise<void> => {
  await page.route('**/notice-test/*', route => {
    const isScript = route.request().url().endsWith('.js')
    return route.fulfill(isScript
      ? { contentType: 'text/javascript', body: readFileSync(new URL('../.output/notice/main.js', import.meta.url)) }
      : { contentType: 'text/html', body: '<!doctype html><html lang="en"><button onclick="start()">Start</button><script type="module" src="main.js"></script></html>' })
  })
  await page.goto('/notice-test/')
  await page.waitForFunction(() => 'heard' in window)
}
const make = (page: Page, change: Partial<Own['room']>): Promise<void> =>
  page.evaluate(change => { Object.assign((window as unknown as Own).room, change) }, change)
const heard = (page: Page): Promise<Own['heard']> => page.evaluate(() => (window as unknown as Own).heard)

test('tells of crying and of movement, not while a phone watches, and plays nothing', async ({ page }) => {
  test.setTimeout(180_000)
  await open(page)
  await page.getByRole('button').click()
  await expect.poll(async () => (await heard(page)).states.at(-1), { timeout: 15_000 }).toEqual({ hears: true, sees: true })
  await make(page, { crying: true, moving: true, watched: true })
  await page.waitForTimeout(25_000)
  expect((await heard(page)).notices).toEqual([])
  await make(page, { watched: false })
  await expect.poll(async () => (await heard(page)).notices, { timeout: 10_000 }).toEqual(['sound'])
  await make(page, { dark: true })
  // Said only once it has lasted a minute.
  await expect.poll(async () => (await heard(page)).states.at(-1), { timeout: 80_000 }).toEqual({ hears: true, sees: 'dark' })
  expect((await heard(page)).speakers).toBe(0)
  await page.evaluate(() => (window as unknown as Own).stop())
  await expect(page.locator('video')).toHaveCount(0)
})

test('tells of movement alone', async ({ page }) => {
  test.setTimeout(60_000)
  await open(page)
  await page.getByRole('button').click()
  await page.waitForTimeout(8_000)
  expect((await heard(page)).notices).toEqual([])
  await make(page, { moving: true })
  await expect.poll(async () => (await heard(page)).notices, { timeout: 20_000 }).toEqual(['motion'])
})

test('says that it doesn’t see a frozen picture', async ({ page }) => {
  test.setTimeout(60_000)
  await open(page)
  await page.getByRole('button').click()
  await expect.poll(async () => (await heard(page)).states.at(-1), { timeout: 15_000 }).toEqual({ hears: true, sees: true })
  await make(page, { frozen: true })
  await expect.poll(async () => (await heard(page)).states.at(-1), { timeout: 15_000 }).toEqual({ hears: true, sees: false })
})

test('says that it neither hears nor sees on a page slowed to one timer a second', async ({ page }) => {
  test.setTimeout(60_000)
  await page.addInitScript(() => {
    const real = window.setInterval.bind(window)
    // Not the made-up room's own.
    window.setInterval = ((run: () => void, every: number) => real(run, every === 100 || every === 500 ? 1_000 : every)) as typeof window.setInterval
  })
  await open(page)
  await page.getByRole('button').click()
  await make(page, { crying: true, moving: true })
  await page.waitForTimeout(25_000)
  const { states, notices } = await heard(page)
  expect(states.filter(({ hears, sees }) => hears || sees)).toEqual([])
  expect(states.at(-1)).toEqual({ hears: false, sees: false })
  expect(notices).toEqual([])
})

test('the sounds this iPad plays itself are not a loud room', async ({ page }) => {
  test.setTimeout(180_000)
  await open(page)
  const sounds = await page.evaluate(() => (window as unknown as Own).sounds)
  for (const id of sounds) {
    for (const gain of [0.02, 0.2]) {
      expect(await page.evaluate(([id, gain]) => (window as unknown as Own).playItself(id, gain), [id, gain] as const), `${id} at ${gain}`).toEqual([])
    }
  }
})
