import { expect, test } from '@playwright/test'
import { readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

const builtAssets = join(process.cwd(), '.output/public/_nuxt')

test('a fresh parent device can open the secure monitor pairing flow', async ({ page }) => {
  await page.goto('/monitor/')
  await expect(page.getByRole('heading', { name: 'Join family monitor' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Scan invitation QR' })).toBeVisible()
  await expect(page.getByLabel('Name this device')).toHaveValue(/^Parent /)
})

test('an invitation link opens straight into joining and drops the code from the address bar', async ({ page }) => {
  await page.goto(`/monitor/?invite=${'a'.repeat(43)}`)
  await expect(page.getByRole('heading', { name: 'Watch the nursery' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Join' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Scan invitation QR' })).toHaveCount(0)
  expect(new URL(page.url()).search).toBe('')
})

test('manual pairing rejects short reusable room codes before making a request', async ({ page }) => {
  await page.goto('/monitor/')
  await page.getByText('Enter invitation manually').click()
  await page.getByLabel('Invitation code').fill('123456')
  await page.getByRole('button', { name: 'Request access' }).click()
  await expect(page.getByRole('alert')).toContainText('not a RiseLight family invitation')
})

test('the optional media engine is not loaded by the bedside light', async ({ page }) => {
  const optionalMediaChunks = readdirSync(builtAssets)
    .filter(file => file.endsWith('.js') && statSync(join(builtAssets, file)).size > 500_000)
  expect(optionalMediaChunks.length).toBeGreaterThan(0)

  await page.goto('/?clock=19:40')
  await expect(page.locator('[aria-label="Parent controls"]')).toBeVisible()
  await page.waitForTimeout(500)
  const loaded = await page.evaluate(() => performance.getEntriesByType('resource').map(entry => new URL(entry.name).pathname))
  for (const chunk of optionalMediaChunks) expect(loaded).not.toContain(`/_nuxt/${chunk}`)
})
