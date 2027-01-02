import { expect, test, type Page } from '@playwright/test'
import { CORNER } from './helpers'

// Inviting and approving a parent's phone from the nursery's settings must not
// move anything on screen. The monitor API is stubbed; the service worker is
// blocked so the stubs, not the static server, answer the API calls.

test.use({ serviceWorkers: 'block' })

const NURSERY = {
  deviceId: 'nursery-device', secret: 'secret', role: 'monitor', monitorId: 'room', householdId: 'home', displayName: 'Nursery'
}
const nurseryRow = { id: 'nursery-device', displayName: 'Nursery', role: 'monitor', lastSeenAt: null, online: true, current: true, revokedAt: null }
const PARENT = 'Parent iPhone'

interface Box { x: number; y: number; width: number; height: number }
const round = (box: Box | null): Box | null =>
  box && { x: Math.round(box.x), y: Math.round(box.y), width: Math.round(box.width), height: Math.round(box.height) }

const stubApi = async (page: Page) => {
  const state = { devices: [nurseryRow] as unknown[], pending: [] as unknown[] }
  await page.route('**/family-devices', route => route.fulfill({ json: { devices: state.devices, pending: state.pending } }))
  await page.route('**/media-token', route => route.fulfill({ status: 503, json: { error: 'No media in this test' } }))
  await page.route('**/pairing-invites', route => route.fulfill({ json: {
    invite: 'i'.repeat(43),
    qrPayload: `https://riselight.test/monitor/?invite=${'i'.repeat(43)}`,
    expiresAt: new Date(Date.now() + 300_000).toISOString(),
    expiresInSeconds: 300
  } }))
  await page.route('**/pairing-requests/*', route => {
    state.pending = []
    state.devices = [...state.devices, { ...nurseryRow, id: 'parent', displayName: PARENT, role: 'viewer', online: false, current: false }]
    return route.fulfill({ json: { status: 'approved', deviceId: 'parent', role: 'viewer' } })
  })
  return state
}

// Wait for the light to be up (the corner target is there) before the tap
// that shows the parent controls, then open settings.
const openSettings = async (page: Page, tapAt: { x: number; y: number }): Promise<void> => {
  await page.goto('/?clock=19:40')
  await expect(page.locator(CORNER)).toBeAttached()
  await page.mouse.click(tapAt.x, tapAt.y)
  await page.getByRole('button', { name: 'Open settings' }).click()
}

const VIEWPORTS = {
  phone: { width: 390, height: 844 },
  iPad: { width: 820, height: 1180 }
}

for (const [name, viewport] of Object.entries(VIEWPORTS)) {
  test.describe(`on ${name}`, () => {
    test.use({ viewport })

    test('inviting, a parent scanning and approving them never shifts the layout', async ({ page }) => {
      test.setTimeout(45_000)
      await page.addInitScript(credential => {
        localStorage.setItem('riselight-onboarded', '1')
        localStorage.setItem('riselight-lock-default-v2', '1')
        localStorage.setItem('nightlight-settings', JSON.stringify({ version: 3, settings: { monitorEnabled: true } }))
        localStorage.setItem('riselight_riselight-monitor-credential-v1', JSON.stringify(credential))
        const shifts: { value: number; sources: string[] }[] = []
        ;(window as unknown as { __shifts: typeof shifts }).__shifts = shifts
        new PerformanceObserver(list => {
          for (const entry of list.getEntries() as (PerformanceEntry & { value: number; sources?: { node?: Node }[] })[]) {
            shifts.push({
              value: entry.value,
              sources: (entry.sources ?? []).map(source => (source.node as Element | undefined)?.className?.toString() ?? '?')
            })
          }
        }).observe({ type: 'layout-shift', buffered: true })
      }, NURSERY)
      const api = await stubApi(page)

      await openSettings(page, { x: viewport.width / 2, y: viewport.height / 2 })
      await page.locator('[data-section="people"]').click()
      await expect(page.getByRole('heading', { name: 'People & invites' })).toBeVisible()
      await expect(page.getByRole('button', { name: 'Invite family' })).toBeVisible()
      await expect(page.getByRole('listitem').filter({ hasText: 'Nursery' })).toBeVisible()

      // From here on, nothing may move. The panel is smaller here than on Light &
      // schedule, and the note of that change arrives a frame late.
      await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))
      await page.evaluate(() => { (window as unknown as { __shifts: unknown[] }).__shifts.length = 0 })
      const slot = page.getByTestId('pairing-slot')
      const list = page.getByRole('heading', { name: 'Who has access' })
      const body = page.locator('.settings-shell__body')
      const layout = async () => ({
        slot: round(await slot.boundingBox()),
        list: round(await list.boundingBox()),
        scrollTop: await body.evaluate(element => element.scrollTop)
      })
      const before = await layout()
      expect(before.slot?.height).toBeGreaterThan(300)

      await page.getByRole('button', { name: 'Invite family' }).click()
      await expect(page.getByRole('img', { name: 'One-time family pairing QR code' })).toBeVisible()
      await expect(page.getByRole('timer')).toContainText('Expires in')
      expect(await layout()).toEqual(before)

      // A parent scans: the next background poll sees their request.
      api.pending = [{ id: 'request-1', displayName: PARENT, fingerprint: '4821 0937', status: 'pending', createdAt: new Date(Date.now() + 1000).toISOString() }]
      await expect(page.getByTestId('pairing-request')).toBeVisible({ timeout: 10_000 })
      await expect(page.getByRole('img', { name: 'One-time family pairing QR code' })).toHaveCount(0)
      expect(await layout()).toEqual(before)

      const approve = page.getByRole('button', { name: 'Approve' })
      await approve.click()
      await expect(slot).toContainText(`${PARENT} can now watch`)
      await expect(page.getByRole('listitem').filter({ hasText: PARENT })).toBeVisible()
      expect(await layout()).toEqual(before)

      // The confirmation clears on its own, back to Invite family.
      await expect(page.getByRole('button', { name: 'Invite family' })).toBeVisible({ timeout: 5_000 })
      expect(await layout()).toEqual(before)

      const shifts = await page.evaluate(() => (window as unknown as { __shifts: { value: number; sources: string[] }[] }).__shifts)
      expect(shifts, 'layout shifts during pairing').toEqual([])
    })
  })
}

test('on a phone, settings opens as a list of sections and each opens as its own page', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.addInitScript(() => {
    localStorage.setItem('riselight-onboarded', '1')
    localStorage.setItem('riselight-lock-default-v2', '1')
  })
  await openSettings(page, { x: 195, y: 422 })
  const dialog = page.getByRole('dialog', { name: 'Settings' })
  await expect(dialog.locator('[data-section="account"]')).toBeVisible()
  await expect(dialog.getByText('Child lock off')).toBeVisible()

  await dialog.locator('[data-section="sound"]').click()
  await expect(dialog.getByRole('heading', { name: 'Sound', exact: true })).toBeFocused()
  await expect(dialog.locator('[data-section="account"]')).toBeHidden()

  await page.keyboard.press('Escape')
  await expect(dialog.locator('[data-section="sound"]')).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
})

test('on an iPad, the sidebar and the chosen section show side by side', async ({ page }) => {
  await page.setViewportSize({ width: 820, height: 1180 })
  await page.addInitScript(() => {
    localStorage.setItem('riselight-onboarded', '1')
    localStorage.setItem('riselight-lock-default-v2', '1')
  })
  await openSettings(page, { x: 410, y: 590 })
  const dialog = page.getByRole('dialog', { name: 'Settings' })
  await expect(dialog.getByRole('heading', { name: 'Light & schedule' })).toBeVisible()
  await dialog.locator('[data-section="account"]').click()
  await expect(dialog.getByRole('heading', { name: 'Account', exact: true })).toBeVisible()
  await expect(dialog.locator('[data-section="light"]')).toBeVisible()
  await expect(dialog.getByRole('button', { name: 'Reset to Default' })).toBeVisible()
})
