import { expect, test } from './fixtures'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const builtAssets = join(process.cwd(), '.output/public/_nuxt')

test('a fresh parent device can open the secure monitor pairing flow', async ({ page }) => {
  await page.goto('/monitor/')
  await page.getByRole('link', { name: 'Scan the code instead' }).click()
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
  await page.getByRole('link', { name: 'Scan the code instead' }).click()
  await page.getByText('Enter invitation manually').click()
  await page.getByLabel('Invitation code').fill('123456')
  await page.getByRole('button', { name: 'Request access' }).click()
  await expect(page.getByRole('alert')).toContainText('not a RiseLight code')
})

test('a pending pairing request can be cancelled to use another invitation', async ({ page }) => {
  let polls = 0
  await page.route('**/pairing-invites/redeem', route => route.fulfill({
    status: 202, contentType: 'application/json',
    body: JSON.stringify({ requestId: '0f8a2c1e-0000-4000-8000-000000000000', fingerprint: 'AB12', status: 'pending' })
  }))
  await page.route('**/pairing-requests/**', route => {
    polls += 1
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: 'pending' }) })
  })
  await page.goto(`/monitor/?invite=${'a'.repeat(43)}`)
  await page.getByRole('button', { name: 'Join' }).click()
  await expect(page.getByText('AB12')).toBeVisible()
  await expect.poll(() => polls).toBeGreaterThan(0)

  await page.getByRole('button', { name: 'Stop' }).click()
  await expect(page.getByText('AB12')).toHaveCount(0)
  const settled = polls
  await page.waitForTimeout(2500)
  expect(polls).toBe(settled)
  // The link's invitation is spent, so its Join goes; scan or paste another.
  await expect(page.getByRole('button', { name: 'Join' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Scan invitation QR' })).toBeVisible()
})

test('the optional media engine is not loaded by the bedside light', async ({ page }) => {
  const optionalMediaChunks = readdirSync(builtAssets)
    // By a name only LiveKit has. Its size says nothing: the light's own code is as large by now.
    .filter(file => file.endsWith('.js') && readFileSync(join(builtAssets, file), 'utf8').includes('livekit.SignalRequest'))
  expect(optionalMediaChunks.length).toBeGreaterThan(0)

  await page.goto('/?clock=19:40')
  await expect(page.getByTestId('first-visit')).toBeVisible()
  await page.getByRole('button', { name: 'Turn off' }).click()
  await expect(page.locator('[aria-label="Parent controls"]')).toBeVisible()
  await page.waitForTimeout(500)
  const loaded = await page.evaluate(() => performance.getEntriesByType('resource').map(entry => new URL(entry.name).pathname))
  for (const chunk of optionalMediaChunks) expect(loaded).not.toContain(`/_nuxt/${chunk}`)
})
