import { readFileSync } from 'node:fs'
import { expect, type Page } from '@playwright/test'

const BUILT = new URL('../../.output/nursery/', import.meta.url)

export type Setting = 'granted' | 'prompt' | 'denied'
export const AGENTS = {
  Safari: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15',
  Chrome: 'Mozilla/5.0 (iPad; CPU OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/143.0.7499.92 Mobile/15E148 Safari/604.1'
}

/**
 * Opens the light of a nursery that has been set up, in a browser that answers
 * as WebKit does: "granted" for 10 minutes after a capture, and after that
 * whatever the website is set to. It asks again after 1 idle minute all the
 * same, and nobody answers (UserMediaPermissionRequestManagerProxy.cpp).
 */
export const openNursery = async (page: Page, scene: {
  camera?: Setting; microphone?: Setting; agent?: keyof typeof AGENTS; homeScreen?: boolean
  /** A camera was open just now, as after setting up. */
  justOpened?: boolean
  /** A browser that can't report permissions. */
  mute?: boolean
  /** Nothing is set up here yet. */
  fresh?: boolean
} = {}): Promise<void> => {
  await page.route('**/nursery-test/*', route => {
    const name = new URL(route.request().url()).pathname.split('/').at(-1)
    if (name) return route.fulfill({ contentType: name.endsWith('.css') ? 'text/css' : 'text/javascript', body: readFileSync(new URL(name, BUILT)) })
    return route.fulfill({
      contentType: 'text/html',
      body: `<!doctype html><html lang="en"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
        <style>html,body,#app{height:100%;margin:0}</style><link rel="stylesheet" href="main.css"><div id="app"></div><script type="module" src="main.js"></script></html>`
    })
  })
  const nursery = { id: '0f8a2c1e-0000-4000-8000-000000000001', displayName: 'Blue room' }
  await page.route('**/*', route => {
    if (route.request().resourceType() !== 'fetch') return route.fallback()
    const name = new URL(route.request().url()).pathname.split('/').at(-1)
    if (name === 'media-token') return route.fulfill({ json: { token: 't', wsUrl: 'wss://test', roomName: 'r', role: 'monitor', purpose: 'video', nursery } })
    if (name === 'family-devices') return route.fulfill({ json: { devices: scene.fresh ? [] : [{ id: 'phone', displayName: 'Phone', role: 'owner', revokedAt: null }], pending: [] } })
    return route.fulfill({ status: 503, json: { error: 'down' } })
  })
  // First, so that the browser's memory below goes by the same clock.
  await page.clock.install({ time: new Date('2027-01-11T22:07:00') })
  await page.addInitScript(({ scene, agent }) => {
    const settings = { camera: scene.camera ?? 'granted', microphone: scene.microphone ?? 'granted' }
    const saved = JSON.parse(sessionStorage.getItem('browser') ?? 'null') as { idle: number | null } | null
    // WebKit's timer doesn't care what the iPad's clock says.
    const steady = () => performance.now()
    const memory = { open: 0, closedAt: saved ? saved.idle === null ? null : steady() - saved.idle : scene.justOpened ? steady() : null }
    addEventListener('pagehide', () => sessionStorage.setItem('browser', JSON.stringify({ idle: memory.open ? 0 : memory.closedAt === null ? null : steady() - memory.closedAt })))
    Object.assign(window, { browser: {
      settings,
      opened: async () => {
        const allowed = settings.camera === 'granted' && settings.microphone === 'granted'
        const recent = memory.open > 0 || (memory.closedAt !== null && steady() - memory.closedAt <= 60_000)
        if (!allowed && !recent) await new Promise(() => undefined)
        memory.open++
      },
      closed: () => { memory.open--; memory.closedAt = steady() }
    } })
    const remembers = () => memory.open > 0 || (memory.closedAt !== null && steady() - memory.closedAt < 10 * 60_000)
    Object.defineProperty(navigator, 'permissions', { configurable: true, value: {
      query: scene.mute ? async () => { throw new TypeError('camera') } : async ({ name }: { name: 'camera' | 'microphone' }) => ({ state: settings[name] === 'prompt' && remembers() ? 'granted' : settings[name] })
    } })
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: agent })
    Object.defineProperty(navigator, 'maxTouchPoints', { configurable: true, value: 5 })
    if (scene.homeScreen) Object.defineProperty(navigator, 'standalone', { configurable: true, value: true })
    Object.defineProperty(navigator, 'wakeLock', { configurable: true, value: {
      request: async () => Object.assign(new EventTarget(), { released: false, release: async () => undefined })
    } })
    if (sessionStorage.getItem('seeded')) return
    sessionStorage.setItem('seeded', '1')
    localStorage.setItem('riselight-onboarded', '1')
    localStorage.setItem('riselight-lock-default-v2', '1')
    localStorage.setItem('nightlight-settings', JSON.stringify({ version: 3, settings: { ...(scene.fresh ? {} : { monitorEnabled: true }), childLock: false } }))
    if (scene.fresh) return
    localStorage.setItem('riselight_riselight-monitor-credential-v1', JSON.stringify({ deviceId: 'nursery', secret: 's', role: 'monitor', monitorId: 'm', householdId: 'h', displayName: 'Blue room' }))
    // It has worked here before.
    localStorage.setItem('riselight-capture-v1', JSON.stringify({ allowed: true, closedAt: scene.justOpened ? Date.now() : Date.now() - 3_600_000 }))
  }, { scene, agent: AGENTS[scene.agent ?? 'Safari'] })
  await page.goto('/nursery-test/')
  await expect(scene.fresh ? page.locator('.night-light') : page.getByTestId('nameplate')).toBeVisible()
  // Only the test moves it from here on, however slow the computer is.
  await page.clock.pauseAt(new Date('2027-01-11T22:07:30'))
}

/** Somebody changes the website's settings in Safari's own sheet. */
export const setTo = (page: Page, change: Partial<Record<'camera' | 'microphone', Setting>>): Promise<void> => page.evaluate(change => {
  Object.assign((window as unknown as { browser: { settings: object } }).browser.settings, change)
}, change)

/** A phone starts or stops watching. */
export const watching = (page: Page, on: boolean): Promise<void> => page.evaluate(on => {
  const { room } = window as unknown as { room: { remoteParticipants: Map<string, object>; emit(event: string): void } }
  if (on) room.remoteParticipants.set('7837fa47-f652-44dd-8347-9b94a192692a', {})
  else room.remoteParticipants.clear()
  room.emit(on ? 'join' : 'leave')
}, on)
