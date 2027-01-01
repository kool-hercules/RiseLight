import { readFileSync } from 'node:fs'
import type { Page } from '@playwright/test'
import type { Facts } from './viewer'
import { silence } from '../silence'

const BUILT = new URL('../../.output/watching/', import.meta.url)
export const BLUE = '0f8a2c1e-0000-4000-8000-000000000001'
export const GREEN = '0f8a2c1e-0000-4000-8000-000000000002'

export interface Scene {
  names?: string[]
  /** Both rooms on screen together. */
  both?: boolean
  ring?: 'on' | 'off'
  /** Someone who has not seen yet that a lost sound no longer rings by itself. */
  news?: boolean
  /** iPads standing upright. */
  upright?: boolean
  /** This browser won't keep the screen on: never, or not before a tap, as Safari. */
  sleepy?: boolean | 'until-tap'
  /** The size of the letters, against the usual. Larger ones are set wide too, as in some computers' fonts. */
  letters?: number
  /** The last picture stays on screen while its connection is lost, as LiveKit leaves it at first. */
  keepsPicture?: boolean
  /** Rooms whose iPad is off. */
  off?: string[]
  /** Rooms whose iPad can't promise that the camera starts by itself. */
  unsure?: string[]
  /** Our server lets this phone change its rooms. */
  canControl?: boolean
  facts?: Record<string, Partial<Facts>>
}

/** Opens the watching page of e2e/watching/ in one state, with a clock the test moves. */
export const openWatching = async (page: Page, scene: Scene = {}): Promise<void> => {
  await silence(page)
  const names = scene.names ?? ['Blue room', 'Green room']
  const ids = [BLUE, GREEN, `${BLUE.slice(0, -1)}3`]
  const family = names.map((displayName, at) => ({ id: ids[at]!, displayName }))
  await page.route('**/watching-test/*', route => {
    const name = new URL(route.request().url()).pathname.split('/').at(-1)
    if (name) return route.fulfill({ contentType: name.endsWith('.css') ? 'text/css' : 'text/javascript', body: readFileSync(new URL(name, BUILT)) })
    return route.fulfill({
      contentType: 'text/html',
      body: `<!doctype html><html lang="en" style="font-size:${100 * (scene.letters ?? 1)}%;font-family:Verdana,DejaVu Sans;letter-spacing:${(scene.letters ?? 1) > 1 ? '.06em' : 'normal'}"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
        <link rel="stylesheet" href="main.css"><div id="app"></div><script type="module" src="main.js"></script></html>`
    })
  })
  await page.route('**/nurseries', route => route.fulfill({ json: {
    familyName: '', homeNurseryId: BLUE, canManage: true, ...(scene.canControl && { canControl: true }),
    nurseries: family.map(room => ({ ...room, online: !scene.off?.includes(room.id), capture: scene.off?.includes(room.id) ? null : scene.unsure?.includes(room.id) ? 'unsure' : 'ready', lastSeenAt: new Date(Date.now() - 300_000).toISOString() }))
  } }))
  await page.route('**/family-invites', route => route.fulfill({ status: 503, json: { error: 'down' } }))
  await page.addInitScript(({ family, scene }) => {
    Object.assign(window, { family, facts: scene.facts })
    Object.defineProperty(navigator, 'wakeLock', { configurable: true, value: { request: async () => {
      if (scene.sleepy === 'until-tap' ? !navigator.userActivation.isActive : scene.sleepy) throw new Error('no')
      const lock = Object.assign(new EventTarget(), { released: false, release: async () => undefined })
      // The phone takes it back: from then on for good, as with a battery that runs low.
      Object.assign(window, { takeScreenBack: () => { scene.sleepy = true; lock.dispatchEvent(new Event('release')) } })
      return lock
    } } })
    // Playwright's own commands count as a touch, and now and then WebKit starts the sound with one. Only a real one may:
    // until then the sound is stopped as soon as it is made, and asking for it waits. As in a real browser, the touch
    // itself starts nothing: the page has to ask again. Sound that started between a touch and its click took the
    // button away from under it, and the click opened the other room.
    let touched = false
    const waiting: (() => void)[] = []
    const touch = (event: Event): void => { touched ||= event.isTrusted }
    for (const type of ['mousedown', 'pointerup', 'touchend', 'click', 'keydown']) window.addEventListener(type, touch, true)
    window.AudioContext = class extends AudioContext {
      constructor(options?: AudioContextOptions) {
        super(options)
        if (!touched) void super.suspend()
      }

      override resume(): Promise<void> {
        if (!touched) return new Promise((done, fail) => { waiting.push(() => { super.resume().then(done, fail) }) })
        for (const go of waiting.splice(0)) go()
        return super.resume()
      }
    }
    if (sessionStorage.getItem('seeded')) return
    sessionStorage.setItem('seeded', '1')
    localStorage.setItem('riselight_riselight-monitor-credential-v1', JSON.stringify({ deviceId: 'phone', secret: 's', role: 'owner', monitorId: 'm', householdId: 'h', displayName: 'Phone' }))
    if (scene.ring) localStorage.setItem('riselight-lost-sound-ring-v1', scene.ring)
    if (!scene.news) localStorage.setItem('riselight-lost-sound-ring-news-v1', 'told')
    if (scene.both) localStorage.setItem('riselight-monitor-two-rooms-v1', JSON.stringify({ deviceId: 'phone', on: true, rooms: [family[0], family[1]] }))
  }, { family, scene })
  await page.clock.install({ time: new Date('2027-01-11T22:07:00') })
  await page.goto(`/watching-test/?${scene.upright ? 'upright' : ''}${scene.keepsPicture ? 'keeps' : ''}`)
  await page.clock.runFor(3_000)
}

/** What happens to a room from now on. */
export const change = (page: Page, id: string, facts: Partial<Facts>): Promise<void> => page.evaluate(([id, facts]) => {
  Object.assign((window as unknown as { room: (id: string) => Facts }).room(id), facts)
}, [id, facts] as const)
