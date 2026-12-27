import { expect, test, type Page } from './fixtures'
import { seedReturningParent } from './helpers'

// Nobody ends up in a second family, or loses a room, without being told. The
// monitor API is stubbed; no media here.

test.use({ serviceWorkers: 'block', viewport: { width: 390, height: 844 } })

const KEY = 'riselight_riselight-monitor-credential-v1'
const INVITE = 'i'.repeat(43)
const LINK = `/monitor/?invite=${INVITE}#nursery=Fox%20nursery`
const PHONE = { deviceId: 'phone', secret: 's'.repeat(43), role: 'owner', monitorId: 'leo', householdId: 'home', displayName: 'Phone' }
const OTHER = { ...PHONE, deviceId: 'phone-again', role: 'viewer', monitorId: 'fox', householdId: 'second-home' }
const rooms = [{ id: 'leo', displayName: 'Leo’s room', online: true }, { id: 'maya', displayName: 'Maya’s room', online: true }]

const stub = async (page: Page, { credential = PHONE as typeof PHONE | null, names = true } = {}) => {
  const api = { redeemed: 0, status: { status: 'pending' } as Record<string, unknown> }
  if (credential) {
    await page.addInitScript(([key, value]) => {
      if (!sessionStorage.getItem('seeded')) localStorage.setItem(key, value)
      sessionStorage.setItem('seeded', '1')
    }, [KEY, JSON.stringify(credential)])
  }
  await page.route('**/media-token', route => route.fulfill({ status: 503, json: { error: 'No media in this test' } }))
  await page.route('**/family-devices', route => route.fulfill({ json: { devices: [], pending: [] } }))
  await page.route('**/family-invites', route => route.fulfill({ status: 503, json: { error: 'down' } }))
  await page.route('**/nursery-claims**', route => route.fulfill({ json: { request: null } }))
  await page.route('**/nurseries', route => names
    ? route.fulfill({ json: { familyName: '', homeNurseryId: 'leo', canManage: true, nurseries: rooms } })
    : route.fulfill({ status: 503, json: { error: 'down' } }))
  await page.route('**/pairing-invites/redeem', route => {
    api.redeemed++
    return route.fulfill({ status: 202, json: { requestId: 'r1', fingerprint: '482109', status: 'pending' } })
  })
  await page.route('**/pairing-requests/*', route => route.fulfill({ json: api.status }))
  return api
}
const stored = (page: Page) => page.evaluate(key => JSON.parse(localStorage.getItem(key) ?? 'null')?.deviceId ?? null, KEY)
const refused = (page: Page) => page.getByRole('group', { name: 'You’re already in a family' })

test('leaving names the rooms this phone will stop showing', async ({ page }) => {
  await stub(page)
  await page.goto('/monitor/')
  await page.getByRole('button', { name: 'Leave this family' }).click()
  const leave = page.getByRole('group', { name: 'Leave this family' })
  await expect(leave).toContainText('This phone will stop showing Leo’s room and Maya’s room.')
  await leave.getByRole('button', { name: 'Cancel' }).click()
  expect(await stored(page)).toBe('phone')
})

test('leaving still warns when the names cannot be loaded', async ({ page }) => {
  await stub(page, { names: false })
  await page.goto('/monitor/')
  await page.getByRole('button', { name: 'Leave this family' }).click()
  await expect(page.getByRole('group', { name: 'Leave this family' })).toContainText('This phone will stop showing every room in your family.')
})

test('a nursery’s link opened in a family is not used, says what it would cost, and offers to add the iPad', async ({ page }) => {
  const api = await stub(page)
  await page.goto(LINK)
  await expect(refused(page)).toContainText('To link to Fox nursery, this phone would have to leave your family, and would stop showing Leo’s room and Maya’s room.')
  expect(page.url()).not.toContain(INVITE)
  await refused(page).getByRole('button', { name: 'Add this iPad to my family instead' }).click()
  await expect(refused(page)).toHaveCount(0)
  const add = page.getByTestId('add-instead')
  await expect(add).toContainText('Add to an existing family')
  await expect(add.getByRole('button', { name: 'Scan the nursery\'s code' })).toBeVisible()
  await add.getByRole('button', { name: 'Cancel' }).click()
  await expect(add).toHaveCount(0)
  expect(api.redeemed).toBe(0)
  expect(await stored(page)).toBe('phone')
})

test('someone who cannot add an iPad is told who can', async ({ page }) => {
  await stub(page, { credential: { ...PHONE, role: 'viewer' }, names: false })
  await page.goto(LINK)
  await expect(refused(page)).toContainText('would stop showing every room in your family')
  await expect(refused(page)).toContainText('ask your family’s owner or an admin to add it')
  await expect(refused(page).getByRole('button')).toHaveText(['OK'])
  await refused(page).getByRole('button', { name: 'OK' }).click()
  await expect(refused(page)).toHaveCount(0)
})

test('after leaving on purpose, the link that was opened can be used', async ({ page }) => {
  const api = await stub(page)
  await page.goto(LINK)
  await expect(refused(page)).toBeVisible()
  await page.getByRole('button', { name: 'Leave this family' }).click()
  await expect(refused(page)).toHaveCount(0)
  await page.getByRole('button', { name: 'Leave', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Link to Fox nursery?' })).toBeVisible()
  expect(api.redeemed).toBe(0)

  api.status = { status: 'approved', credential: OTHER }
  await page.getByRole('button', { name: 'Link to Fox nursery' }).click()
  await expect(page.getByRole('button', { name: 'Leave this family' })).toBeVisible()
  await expect(refused(page)).toHaveCount(0)
  expect(await stored(page)).toBe('phone-again')
})

test('a family joined in another tab is kept, before and after the link is used', async ({ page }) => {
  const api = await stub(page, { credential: null })
  const joinElsewhere = () => page.evaluate(([key, value]) => localStorage.setItem(key, value), [KEY, JSON.stringify(PHONE)])
  await page.goto(LINK)
  await expect(page.getByRole('heading', { name: 'Link to Fox nursery?' })).toBeVisible()
  await joinElsewhere()
  await page.getByRole('button', { name: 'Link to Fox nursery' }).click()
  await expect(refused(page)).toContainText('The link hasn’t been used.')
  expect(api.redeemed).toBe(0)

  await page.evaluate(key => localStorage.removeItem(key), KEY)
  await page.goto(LINK)
  await page.getByRole('button', { name: 'Link to Fox nursery' }).click()
  await expect(page.getByText('482109')).toBeVisible()
  await joinElsewhere()
  api.status = { status: 'approved', credential: OTHER }
  await expect(refused(page)).toContainText('Another tab linked this phone first')
  expect(await stored(page)).toBe('phone')
})

test('an invitation from a person says the same, and leads to adding the iPad', async ({ page }) => {
  const api = await stub(page)
  await page.goto(`/join/#i=${INVITE}`)
  await expect(page.getByText('would stop showing Leo’s room and Maya’s room')).toBeVisible()
  await page.getByRole('button', { name: 'Add the iPad to my family instead' }).click()
  await expect(page.getByTestId('add-instead')).toContainText('Add to an existing family')
  expect(new URL(page.url()).pathname).toBe('/monitor/')
  expect(api.redeemed).toBe(0)
})

for (const [device, viewport] of [['iPad', { width: 820, height: 1180 }], ['phone', { width: 390, height: 844 }]] as const) {
  test(`a new nursery is asked about once more: ${device} size`, async ({ page }) => {
    await page.setViewportSize(viewport)
    await seedReturningParent(page)
    await stub(page, { credential: null })
    let made = 0
    await page.route('**/monitor-bootstrap', route => {
      made++
      return route.fulfill({ status: 201, json: {
        credential: { ...PHONE, deviceId: 'ipad', role: 'monitor', monitorId: 'fox' }, monitor: { id: 'fox', displayName: 'Fox nursery' }
      } })
    })
    await page.goto('/')
    await expect(page.locator('[aria-label^="Hold for 2 seconds"]')).toBeAttached()
    await page.mouse.click(viewport.width / 2, viewport.height / 2)
    await page.getByRole('button', { name: 'Settings' }).click()
    const dialog = page.getByRole('dialog', { name: 'Settings' })
    await dialog.locator('[data-section="nurseries"]').click()
    await dialog.getByRole('switch', { name: 'Baby monitor' }).click()
    await dialog.getByRole('button', { name: 'No, set up a new nursery' }).click()

    const ask = dialog.getByTestId('separate-family')
    await expect(ask).toContainText('starts a separate family')
    await expect(ask.getByRole('button', { name: 'Add to my family' })).toBeInViewport({ ratio: 1 })
    await expect(ask.getByRole('button', { name: 'No, this is our first nursery' })).toBeInViewport({ ratio: 1 })
    expect(made).toBe(0)
    await ask.getByRole('button', { name: 'No, this is our first nursery' }).click()
    await expect(ask).toHaveCount(0)
    expect(made).toBe(1)
    expect(await stored(page)).toBe('ipad')
  })
}
