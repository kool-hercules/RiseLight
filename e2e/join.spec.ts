import { devices } from '@playwright/test'
import { expect, test, type Page } from './fixtures'

// The invited person's side, and inviting from a parent's phone, with the
// monitor API stubbed. tests/familyInvites.test.ts covers the API itself.

// The service worker would answer navigations instead of the stubs.
test.use({ serviceWorkers: 'block', viewport: { width: 390, height: 844 } })

const TOKEN = 'tOk3n_-'.repeat(6) + 'z'
const LINK = `/join/#i=${TOKEN}`
const PARENT = { deviceId: 'parent', secret: 'parent-secret', role: 'owner', monitorId: 'room', householdId: 'home', displayName: 'Evan' }
const JOINED = { deviceId: 'grandma', secret: 'x', role: 'viewer', monitorId: 'room', householdId: 'home', displayName: 'Grandma' }
const later = () => new Date(Date.now() + 86_400_000).toISOString()

const stubJoin = async (page: Page) => {
  const state = { redeemed: [] as Record<string, unknown>[], urls: [] as string[], answer: { status: 'pending' } as Record<string, unknown> }
  page.on('request', request => state.urls.push(request.url()))
  await page.route('**/media-token', route => route.fulfill({ status: 503, json: { error: 'No media in this test' } }))
  await page.route('**/family-invites', route => route.fulfill({ json: {
    role: 'caregiver', accessExpiresAt: null, invitableRoles: [], canAddOwnDevice: true, nurseries: [], invites: [], pending: []
  } }))
  await page.route('**/pairing-invites/redeem', route => {
    state.redeemed.push(route.request().postDataJSON())
    return route.fulfill({ status: 202, json: { requestId: 'r1', fingerprint: '482109', status: 'pending', kind: 'member', inviterName: 'Evan', expiresAt: later() } })
  })
  await page.route('**/pairing-requests/*', route => route.fulfill({ json: state.answer }))
  return state
}

const askToJoin = async (page: Page) => {
  await page.goto(LINK)
  await page.getByLabel('Your name').fill('Grandma')
  await page.getByRole('button', { name: 'Ask to join' }).click()
  await expect(page.getByRole('heading', { name: 'Waiting for Evan to approve' })).toBeVisible()
}

test('a link asks, survives closing the page, and ends watching the nursery', async ({ page }) => {
  const api = await stubJoin(page)
  await page.goto(LINK)
  await expect(page.getByRole('heading', { name: 'You’re invited to watch a nursery' })).toBeVisible()
  // Opening the link spends nothing.
  expect(api.redeemed).toEqual([])
  await page.getByLabel('Your name').fill('Grandma')
  await page.getByRole('button', { name: 'Ask to join' }).click()
  await expect(page.getByText('482109')).toBeVisible()
  expect(api.redeemed).toHaveLength(1)
  expect(api.redeemed[0]).toMatchObject({ invite: TOKEN, deviceName: 'Grandma' })

  // Coming back by the app's own front door finds the request again.
  await page.goto('/')
  await expect(page.getByText('482109')).toBeVisible()
  expect(new URL(page.url()).pathname).toBe('/join/')

  api.answer = { status: 'approved', credential: JOINED }
  await page.reload()
  await expect(page.getByRole('heading', { name: 'You’re in' })).toBeVisible()
  await page.getByRole('link', { name: 'Watch the nursery' }).click()
  await expect(page.getByRole('button', { name: 'More' })).toBeVisible()
  expect(api.redeemed).toHaveLength(1)
})

test('the token leaves the address bar, history, storage and every request URL', async ({ page }) => {
  const api = await stubJoin(page)
  await askToJoin(page)
  expect(page.url()).not.toContain(TOKEN)
  expect(await page.evaluate(() => JSON.stringify([history.state, { ...localStorage }, { ...sessionStorage }]))).not.toContain(TOKEN)
  expect(api.urls.filter(url => url.includes(TOKEN) && !url.includes('/join/#'))).toEqual([])
  await page.goto('/monitor/')
  await expect(page.getByText('482109')).toBeVisible()
  await page.goBack()
  expect(page.url()).not.toContain(TOKEN)
})

for (const [what, query] of [['an iPad’s code', ''], ['a code for iPads and phones', `invite=${'i'.repeat(43)}&`]]) {
  test(`a phone that waits for approval stays on that screen when it opens ${what}`, async ({ page }) => {
    const api = await stubJoin(page)
    await askToJoin(page)
    await page.goto(`/monitor/?${query}claim=${'c'.repeat(43)}`)
    await expect(page.getByRole('heading', { name: 'Waiting for Evan to approve' })).toBeVisible()
    await expect(page.getByText('482109')).toBeVisible()
    await expect(page.getByText('The iPad’s code hasn’t been used.')).toBeVisible()
    expect(page.url()).not.toMatch(/claim|invite/)
    expect(api.redeemed).toHaveLength(1)
  })
}

for (const [reason, title] of [
  ['expired', 'This invitation has expired'],
  ['used', 'This invitation was already used'],
  ['cancelled', 'This invitation was cancelled']
]) {
  test(`explains an invitation that is ${reason}, and takes another code`, async ({ page }) => {
    await stubJoin(page)
    await page.route('**/pairing-invites/redeem', route => route.fulfill({ status: 410, json: { error: 'Gone', reason } }))
    await page.goto(LINK)
    await page.getByLabel('Your name').fill('Grandma')
    await page.getByRole('button', { name: 'Ask to join' }).click()
    await expect(page.getByRole('heading', { name: title })).toBeVisible()
    await page.getByRole('button', { name: 'Enter another code' }).click()
    await expect(page.getByLabel('Invitation code')).toBeVisible()
  })
}

test('a typed code works, and a wrong one is caught before asking', async ({ page }) => {
  const api = await stubJoin(page)
  await page.goto('/join/')
  await page.getByLabel('Invitation code').fill('123456')
  await page.getByRole('button', { name: 'Continue' }).click()
  await expect(page.getByRole('alert')).toContainText('isn’t a RiseLight invitation')
  await page.getByLabel('Invitation code').fill('rl 7k2m9 qxdpa')
  await page.getByRole('button', { name: 'Continue' }).click()
  await page.getByLabel('Your name').fill('Grandma')
  await page.getByRole('button', { name: 'Ask to join' }).click()
  await expect(page.getByText('482109')).toBeVisible()
  expect(api.redeemed[0]).toMatchObject({ code: '7K2M9QXDPA' })
})

for (const icon of [false, true]) {
  test(`an iPhone hears that ${icon ? 'its Home Screen icon' : 'this browser'} is linked by itself`, async ({ browser }) => {
    const context = await browser.newContext({ ...devices['iPhone 13'], defaultBrowserType: undefined, serviceWorkers: 'block' } as never)
    const page = await context.newPage()
    if (icon) await page.addInitScript(() => Object.defineProperty(navigator, 'standalone', { value: true }))
    const api = await stubJoin(page)
    api.answer = { status: 'approved', credential: JOINED }
    await page.goto(LINK)
    // They opened a link, so there is no code to speak of.
    await expect(page.getByText(`This links only this ${icon ? 'Home Screen icon' : 'browser'}.`)).toContainText('copy the link from the message and paste it there')
    await page.getByLabel('Your name').fill('Sam')
    await page.getByRole('button', { name: 'Ask to join' }).click()
    await expect(page.getByRole('heading', { name: 'You’re in', exact: true })).toBeVisible({ timeout: 15_000 })
    // A sitter isn't offered that.
    await expect(page.getByText('If that isn’t offered, ask the family for another invitation.')).toBeVisible()
    await context.close()
  })
}

test('a phone already in a family does not spend the invitation', async ({ page }) => {
  const api = await stubJoin(page)
  await page.route('**/nurseries', route => route.fulfill({ json: { familyName: '', homeNurseryId: 'm', canManage: false, nurseries: [] } }))
  await page.addInitScript(credential => localStorage.setItem('riselight_riselight-monitor-credential-v1', JSON.stringify(credential)), JOINED)
  await page.goto(LINK)
  await expect(page.getByRole('heading', { name: 'You’re already in a family' })).toBeVisible()
  // No names to be had: it warns all the same.
  await expect(page.getByText('would stop showing every room in your family')).toBeVisible()
  await expect(page.getByText('ask your family’s owner or an admin')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Add the iPad to my family instead' })).toHaveCount(0)
  expect(page.url()).not.toContain(TOKEN)
  expect(api.redeemed).toEqual([])
})

test("a parent's phone invites, sees the request, approves it, and cancels another", async ({ page }) => {
  const state = { invites: [] as Record<string, unknown>[], pending: [] as unknown[] }
  await page.addInitScript(credential => localStorage.setItem('riselight_riselight-monitor-credential-v1', JSON.stringify(credential)), PARENT)
  await page.route('**/media-token', route => route.fulfill({ status: 503, json: { error: 'No media in this test' } }))
  await page.route('**/family-devices', route => route.fulfill({ json: { devices: [], pending: [] } }))
  await page.route('**/family-invites', route => {
    if (route.request().method() === 'POST') {
      state.invites = [{ id: 'i1', ...route.request().postDataJSON(), status: 'active', createdAt: new Date().toISOString(), expiresAt: later(), canCancel: true }]
      return route.fulfill({ status: 201, json: { id: 'i1', kind: 'member', link: `https://riselight.test${LINK}`, code: 'RL-7K2M9-QXDPA', expiresAt: later() } })
    }
    return route.fulfill({ json: {
      role: 'owner', accessExpiresAt: null, invitableRoles: ['admin', 'caregiver', 'sitter'], canAddOwnDevice: true,
      nurseries: [{ id: 'n1', displayName: 'Nursery' }], invites: state.invites, pending: state.pending
    } })
  })
  await page.route('**/family-invites/i1', route => {
    state.invites[0].status = 'cancelled'
    state.invites[0].canCancel = false
    return route.fulfill({ json: { cancelled: true } })
  })
  const decided: unknown[] = []
  await page.route('**/pairing-requests/r1', route => {
    const body = route.request().postDataJSON()
    decided.push(body)
    if (body.action === 'approve' && body.code !== '482109') return route.fulfill({ status: 403, json: { error: 'That code doesn’t match. 4 tries left.' } })
    state.pending = []
    return route.fulfill({ json: { status: 'approved' } })
  })

  await page.goto('/monitor/')
  await page.getByRole('button', { name: 'More' }).click()
  await page.getByRole('button', { name: /^People and invitations/ }).click()
  await page.getByRole('button', { name: 'Invite someone' }).click()
  await page.getByLabel('Who is it for?').fill('Grandma')
  await page.getByRole('button', { name: 'Make invitation' }).click()
  await expect(page.getByText('RL-7K2M9-QXDPA')).toBeVisible()
  await page.getByRole('button', { name: 'Show QR code' }).click()
  await expect(page.getByAltText('Invitation QR code')).toBeVisible()
  await page.getByTestId('invite-ready').getByRole('button', { name: 'Done' }).click()

  await page.getByRole('button', { name: 'Cancel invitation: Grandma' }).click()
  await page.getByRole('button', { name: 'Yes, cancel it' }).click()
  await expect(page.getByRole('list', { name: 'Invitations' })).toContainText('Cancelled')

  const other = {
    id: 'r0', displayName: 'Uncle Bob', status: 'pending', createdAt: new Date(Date.now() - 60_000).toISOString(),
    purpose: 'member', role: 'caregiver', label: 'Bob', invitedBy: 'Evan', canDecide: true
  }
  state.pending = [other, {
    id: 'r1', displayName: 'Grandma Sue', status: 'pending', createdAt: new Date().toISOString(),
    purpose: 'member', role: 'caregiver', label: 'Grandma', invitedBy: 'Evan', canDecide: true
  }]
  const card = page.getByTestId('join-request').filter({ hasText: 'Grandma Sue wants to join' })
  await expect(card).toBeVisible({ timeout: 12_000 })
  await expect(page.getByLabel('2 waiting for approval')).toBeVisible()
  const approve = card.getByRole('button', { name: 'Approve' })
  await expect(approve).toBeDisabled()
  const code = card.getByRole('textbox')
  await code.fill('111111')
  const before = await approve.boundingBox()

  // Someone else answers the request above while the code is being typed. The
  // list reloads (the badge shows it), but nothing moves or is cleared.
  state.pending = state.pending.slice(1)
  await expect(page.getByLabel('1 waiting for approval')).toBeVisible({ timeout: 12_000 })
  await expect(code).toHaveValue('111111')
  expect(await approve.boundingBox()).toEqual(before)

  await approve.click()
  await expect(card).toContainText('4 tries left')
  expect(await approve.boundingBox()).toEqual(before)
  await code.fill('482 109')
  await approve.click()
  await expect(page.getByTestId('join-request')).toHaveCount(0)
  expect(decided).toEqual([{ action: 'approve', code: '111111' }, { action: 'approve', code: '482109' }])
})
