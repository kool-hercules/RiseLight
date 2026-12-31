import { expect, test, type Page } from './fixtures'
import { CORNER, seedReturningParent } from './helpers'

// The static e2e server has no API, so the monitor routes are answered here.
// context.route also sees requests the service worker makes, so a worker that
// fetched and cached these would be caught.
const CREDENTIAL_KEY = 'riselight_riselight-monitor-credential-v1'
const credential = {
  deviceId: '7837fa47-f652-44dd-8347-9b94a192692a',
  secret: 'device-secret-from-pairing',
  role: 'viewer',
  monitorId: 'm',
  householdId: 'h',
  displayName: 'Parent iPhone'
}

// Every cached URL path, across every cache on this origin.
const cachedPaths = (page: Page) => page.evaluate(async () => {
  const paths: string[] = []
  for (const name of await caches.keys()) {
    for (const request of await (await caches.open(name)).keys()) paths.push(`${name} ${new URL(request.url).pathname}`)
  }
  return paths
})

test('the service worker never caches an API response that carries a device secret', async ({ page, context }) => {
  await context.route('**/pairing-requests/**', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ status: 'approved', credential })
  }))
  await context.route('**/family-devices', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ devices: [], pending: [] })
  }))
  await seedReturningParent(page)
  await page.goto('/')
  await expect(page.locator(CORNER)).toBeVisible()
  await page.waitForFunction(() => !!navigator.serviceWorker.controller)

  const secret = await page.evaluate(async () => {
    const approved = await fetch('/pairing-requests/0f8a2c1e', { headers: { 'x-pairing-device-secret': 'pairing-secret' } })
    await fetch('/family-devices', { headers: { authorization: 'Device a.b' } })
    // A plain GET with no secret header must not be cached either.
    await fetch('/pairing-requests/0f8a2c1e')
    // Then a static file the worker does cache: its write is queued after any
    // write for the API calls above, so once it lands, theirs would have too.
    await fetch('/icons/icon-192.png?sentinel')
    return (await approved.json()).credential.secret
  })
  expect(secret).toBe(credential.secret)
  await expect.poll(() => page.evaluate(async () => !!(await caches.match('/icons/icon-192.png?sentinel')))).toBe(true)

  const paths = await cachedPaths(page)
  expect(paths.filter(path => /pairing-requests|family-devices/.test(path))).toEqual([])

  // Offline, the API fails instead of answering from a stale copy.
  await context.unrouteAll()
  await context.setOffline(true)
  const offline = await page.evaluate(() => fetch('/family-devices').then(response => response.status, () => 'failed'))
  expect(offline).toBe('failed')
})

test('the new worker deletes caches an older worker filled with API responses', async ({ page }) => {
  // A file the app does not run on, so no worker registers before the seed.
  await page.goto('/manifest.webmanifest')
  await page.evaluate(async () => {
    const old = await caches.open('riselight-v4')
    await old.put('/pairing-requests/0f8a2c1e', new Response('{"credential":{"secret":"old"}}'))
    await old.put('/family-devices', new Response('{"devices":[]}'))
  })

  await seedReturningParent(page)
  await page.goto('/')
  await page.waitForFunction(() => !!navigator.serviceWorker.controller)

  await expect.poll(() => page.evaluate(() => caches.keys())).not.toContain('riselight-v4')
  expect((await cachedPaths(page)).filter(path => /pairing-requests|family-devices/.test(path))).toEqual([])
})

test.describe('leaving the family', () => {
  // No worker here: its activate step would drop the seeded cache itself and
  // hide whether leaving purges it.
  test.use({ serviceWorkers: 'block' })

  test('removes the stored secret and any cached API response, and nothing else', async ({ page, context }) => {
    // The nursery has removed this phone, which offers "Link this phone again".
    await context.route('**/media-token', route => route.fulfill({
      status: 403,
      contentType: 'application/json',
      body: JSON.stringify({ error: 'Device access was revoked' })
    }))
    await context.route('**/nurseries', route => route.fulfill({ status: 401, json: { error: 'Device authorization failed' } }))
    await page.goto('/manifest.webmanifest')
    await page.evaluate(async ({ key, value }) => {
      localStorage.setItem(key, JSON.stringify(value))
      // What an older worker could have left behind.
      const old = await caches.open('riselight-v4')
      await old.put('/pairing-requests/0f8a2c1e', new Response(JSON.stringify({ credential: value })))
      await old.put('/family-devices', new Response('{"devices":[]}'))
      await old.put('/icon.svg', new Response('<svg/>'))
    }, { key: CREDENTIAL_KEY, value: credential })

    await page.goto('/monitor/')
    await page.getByRole('button', { name: 'Link this phone again' }).click()
    await expect(page.getByRole('heading', { name: 'Link this phone' })).toBeVisible({ timeout: 15_000 })

    expect(await page.evaluate(key => localStorage.getItem(key), CREDENTIAL_KEY)).toBeNull()
    await expect.poll(() => cachedPaths(page)).toEqual(['riselight-v4 /icon.svg'])
  })
})
