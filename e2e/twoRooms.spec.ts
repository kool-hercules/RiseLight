import type { Request } from '@playwright/test'
import { expect, test, type Page } from './fixtures'

// The page around two rooms: opening, reloading and closing it. No media here,
// so both rooms keep trying to connect.
const maya = { id: '0f8a2c1e-0000-4000-8000-000000000001', displayName: 'Maya', online: true }
const leo = { id: '0f8a2c1e-0000-4000-8000-000000000002', displayName: 'Leo', online: false }

const watch = async (page: Page, nurseries: unknown[]): Promise<string[]> => {
  const asked: string[] = []
  await page.addInitScript(() => localStorage.setItem('riselight_riselight-monitor-credential-v1', JSON.stringify({
    deviceId: '0f8a2c1e-0000-4000-8000-0000000000aa', secret: 's'.repeat(43), role: 'owner', monitorId: 'm', householdId: 'h', displayName: 'Phone'
  })))
  await page.route('**/nurseries', route => route.fulfill({ json: { familyName: '', homeNurseryId: maya.id, canManage: true, nurseries } }))
  await page.route('**/family-invites', route => route.fulfill({ status: 503, json: { error: 'down' } }))
  await page.route('**/media-token', route => {
    asked.push((route.request().postDataJSON() as { nurseryId?: string }).nurseryId ?? 'home')
    return route.fulfill({ status: 503, json: { error: 'down' } })
  })
  await page.goto('/monitor/')
  return asked
}
const room = (page: Page, name: string) => page.getByRole('region', { name })

test('shows two rooms, each connecting by itself, and still does after a reload', async ({ page }) => {
  const asked = await watch(page, [maya, leo])
  await page.getByRole('button', { name: 'See both rooms' }).click()
  await expect(room(page, 'Maya')).toContainText('Reconnecting')
  await expect(room(page, 'Leo')).toContainText('Reconnecting')
  await expect.poll(() => asked).toEqual(expect.arrayContaining([maya.id, leo.id]))
  await expect(page.getByText('No sound from Maya or Leo right now')).toBeAttached()
  await expect(page.getByRole('button', { name: 'See both rooms' })).toHaveAttribute('aria-pressed', 'true')

  await page.reload()
  await expect(room(page, 'Leo')).toBeVisible()

  await page.getByRole('group', { name: 'Nursery' }).getByRole('button', { name: /Leo/ }).click()
  await expect(room(page, 'Maya')).toHaveCount(0)
  await expect(page.getByRole('group', { name: 'Nursery' }).getByRole('button', { name: /Leo/ })).toHaveAttribute('aria-pressed', 'true')
  await expect.poll(() => asked.at(-1)).toBe(leo.id)
})

test('changes nothing for a family with one nursery', async ({ page }) => {
  const listed = page.waitForResponse('**/nurseries')
  await watch(page, [maya])
  await listed
  await expect(page.getByRole('button', { name: 'More' })).toBeVisible()
  await expect(page.getByRole('group', { name: 'Nursery' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: /^See (both|two) rooms$/ })).toHaveCount(0)
})

for (const both of [false, true]) {
  test(`asks again for a room whose request nobody answers, with ${both ? 'two rooms' : 'one room'}`, async ({ page }) => {
    await watch(page, both ? [maya, leo] : [maya])
    if (both) await page.getByRole('button', { name: 'See both rooms' }).click()
    // Held for good. Only the page after the reload counts.
    const asked: Request[] = []
    const ended: Request[] = []
    page.on('framenavigated', () => { asked.length = ended.length = 0 })
    page.on('requestfailed', request => { if (asked.includes(request)) ended.push(request) })
    await page.route('**/media-token', route => { asked.push(route.request()) })
    await page.clock.install()
    await page.reload()
    const status = both ? room(page, 'Maya').locator('.room-strip__status') : page.locator('.room-strip__status')
    const rooms = both ? 2 : 1
    await expect.poll(() => asked.length).toBe(rooms)
    await expect(status).toHaveText('Connecting')
    // Past the limit of 15 seconds, and the first wait of one.
    await page.clock.runFor(17_000)
    await expect.poll(() => asked.length).toBe(2 * rooms)
    await expect.poll(() => ended.length).toBe(rooms)
  })
}
