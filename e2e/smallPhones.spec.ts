import { expect, test, type Page } from './fixtures'

// Words on the watching page never lie over each other on a small phone, and
// what doesn't fit scrolls. No media here, so the room keeps trying to connect.
const LONG = 'Maximiliana-Alexandrina Montgomeryshire'
const OTHER = 'Bartholomew Christopherson-Featherstone'
const id = (last: number) => `0f8a2c1e-0000-4000-8000-00000000000${last}`

/** Off, with everything it says to those who already watch, and on with the question about the beeps. */
const checkRing = async (page: Page): Promise<void> => {
  const ring = page.getByRole('switch', { name: 'Ring if the sound stays gone for 2 minutes' })
  await expect(page.getByText('This page can’t notify you')).toBeAttached()
  expect(await overlaps(page)).toEqual([])
  await ring.scrollIntoViewIfNeeded()
  await expect(ring).toBeInViewport({ ratio: 1 })
  await ring.click()
  await expect(page.getByText(/three beeps|test beeps/)).toBeVisible()
  expect(await overlaps(page)).toEqual([])
  await ring.click()
  await expect(ring).toHaveAttribute('aria-checked', 'false')
}

const overlaps = (page: Page): Promise<string[]> => page.evaluate(() => {
  const words: { element: Element; text: string; box: DOMRect }[] = []
  /** What is left of a text once everything around it has cut it off. */
  const seen = (element: Element, box: DOMRect): DOMRect => {
    let [left, top, right, bottom] = [box.left, box.top, box.right, box.bottom]
    for (let around: Element | null = element; around; around = around.parentElement) {
      if (getComputedStyle(around).overflow === 'visible') continue
      const edge = around.getBoundingClientRect()
      left = Math.max(left, edge.left); top = Math.max(top, edge.top); right = Math.min(right, edge.right); bottom = Math.min(bottom, edge.bottom)
    }
    return new DOMRect(left, top, Math.max(0, right - left), Math.max(0, bottom - top))
  }
  const walker = document.createTreeWalker(document.querySelector('main')!, NodeFilter.SHOW_TEXT)
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const element = node.parentElement!
    if (!node.textContent?.trim() || element.closest('select') || !element.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue
    const range = document.createRange()
    range.selectNodeContents(node)
    for (const box of range.getClientRects()) words.push({ element, text: node.textContent.trim(), box: seen(element, box) })
  }
  return words.flatMap((one, index) => words.slice(index + 1)
    .filter(other => one.element !== other.element && !one.element.contains(other.element) && !other.element.contains(one.element))
    .filter(({ box }) => Math.min(one.box.right, box.right) - Math.max(one.box.left, box.left) > 3 &&
      Math.min(one.box.bottom, box.bottom) - Math.max(one.box.top, box.top) > 3)
    .map(other => `${one.text} / ${other.text}`))
})

for (const viewport of [{ width: 320, height: 568 }, { width: 568, height: 320 }, { width: 667, height: 375 }]) {
  for (const rooms of [1, 2]) {
    test(`no words cover others at ${viewport.width}x${viewport.height}, ${rooms} in the family`, async ({ page }) => {
      await page.setViewportSize(viewport)
      await page.addInitScript(() => {
        // The longest notes: this browser won't keep the screen on.
        Object.defineProperty(navigator, 'wakeLock', { configurable: true, value: { request: async () => { throw new Error('no') } } })
        localStorage.setItem('riselight_riselight-monitor-credential-v1', JSON.stringify({
          deviceId: '0f8a2c1e-0000-4000-8000-0000000000aa', secret: 's'.repeat(43), role: 'owner', monitorId: 'm', householdId: 'h', displayName: 'Phone'
        }))
      })
      const nurseries = [{ id: id(1), displayName: LONG, online: true }, { id: id(2), displayName: OTHER, online: false }].slice(0, rooms)
      await page.route('**/nurseries', route => route.fulfill({ json: { familyName: '', homeNurseryId: id(1), canManage: true, nurseries } }))
      await page.route('**/family-invites', route => route.fulfill({ status: 503, json: { error: 'down' } }))
      await page.route('**/media-token', route => route.fulfill({ status: 503, json: { error: 'The nursery can’t be reached just now. This phone keeps trying.' } }))
      await page.goto('/monitor/')
      await expect(page.getByText('This phone may turn its screen off by itself')).toBeVisible()
      await expect(page.getByText(/reconnecting/i).first()).toBeAttached()
      await expect(page.getByText('a lost sound no longer rings by itself')).toBeAttached()
      await checkRing(page)
      const last = page.getByRole('button', { name: 'Full screen' })
      await last.scrollIntoViewIfNeeded()
      await expect(last).toBeInViewport({ ratio: 1 })
      if (rooms === 1) return
      await page.getByRole('button', { name: 'See both rooms' }).click()
      await expect(page.getByRole('region', { name: OTHER })).toBeVisible()
      await checkRing(page)
    })
  }
}

/** The page as in the iPhone app: iOS's side answers that everything is heard, with the ring off. */
const inTheApp = (page: Page) => page.addInitScript(() => {
  const answer = async (plugin: string, method: string, options: { prefixedKey?: string; nurseryId?: string } = {}): Promise<unknown> => {
    if (plugin === 'SecureStorage') {
      return { success: true, keys: [], data: options.prefixedKey?.includes('monitor-credential')
        ? JSON.stringify({ deviceId: '0f8a2c1e-0000-4000-8000-0000000000aa', secret: 's'.repeat(43), role: 'owner', monitorId: 'm', householdId: 'h', displayName: 'Phone' })
        : null }
    }
    if (plugin !== 'MonitorAudio') return {}
    return {
      state: 'connected', muted: false, nurseryPresent: true, alerting: false, accessRemoved: false, heard: true, heardBefore: true,
      nurseryId: options.nurseryId ?? '0f8a2c1e-0000-4000-8000-000000000001', lostSoundRing: false, notifications: 'allowed'
    }
  }
  const has = (name: string, ...methods: string[]) => ({ name, methods: [{ name: 'addListener' }, ...['removeListener', ...methods].map(method => ({ name: method, rtype: 'promise' }))] })
  // An app build knows its server; this one is the website's.
  let nuxt: { config?: { public: { monitorApiBase: string } } } | undefined
  Object.defineProperty(window, '__NUXT__', {
    configurable: true, get: () => nuxt, set: value => { if (value?.config) value.config.public.monitorApiBase = location.origin; nuxt = value }
  })
  Object.assign(window, {
    webkit: { messageHandlers: { bridge: { postMessage: () => undefined } } },
    Capacitor: {
      PluginHeaders: [
        has('App', 'getLaunchUrl'),
        has('SecureStorage', 'setSynchronizeKeychain', 'internalGetItem', 'internalSetItem', 'internalRemoveItem', 'clearItemsWithPrefix', 'getPrefixedKeys'),
        has('MonitorAudio', 'start', 'stop', 'recheck', 'getStatus', 'setMuted', 'setBackgroundAudio', 'setBoost', 'setNurseryName', 'setLostSoundRing', 'playRingSample')
      ],
      nativePromise: answer,
      nativeCallback: async () => 'listener'
    }
  })
})

for (const viewport of [{ width: 320, height: 568 }, { width: 568, height: 320 }]) {
  test(`the app's words about Focus fit at ${viewport.width}x${viewport.height}, with one room and two`, async ({ page }) => {
    await page.setViewportSize(viewport)
    await inTheApp(page)
    const nurseries = [{ id: id(1), displayName: LONG, online: true }, { id: id(2), displayName: OTHER, online: true }]
    await page.route('**/nurseries', route => route.fulfill({ json: { familyName: '', homeNurseryId: id(1), canManage: true, nurseries } }))
    await page.route('**/family-invites', route => route.fulfill({ status: 503, json: { error: 'down' } }))
    await page.route('**/media-token', route => route.fulfill({ status: 503, json: { error: 'down' } }))
    await page.goto('/monitor/')
    for (const rooms of [1, 2]) {
      if (rooms === 2) await page.getByRole('button', { name: 'See both rooms' }).click()
      await expect(page.getByRole('region', { name: OTHER })).toHaveCount(rooms - 1)
      const words = page.getByText('Sleep or another Focus can hide the notification')
      const ring = page.getByRole('switch', { name: 'Ring if the sound stays gone for 2 minutes' })
      await ring.scrollIntoViewIfNeeded()
      await expect(words).toBeInViewport({ ratio: 1 })
      await expect(ring).toBeInViewport({ ratio: 1 })
      expect(await overlaps(page)).toEqual([])
    }
  })
}
