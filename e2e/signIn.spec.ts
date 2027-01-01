import { expect, test, type Page } from './fixtures'

// Signing in on the web, with the server and the provider played by the test.
const KEY = 'riselight_riselight-monitor-credential-v1'
const PENDING = 'riselight_riselight-sign-in-v1'
const PARENT = { deviceId: 'phone', secret: 's'.repeat(43), role: 'owner', monitorId: 'blue', householdId: 'home', displayName: 'Phone' }
const IN_FAMILY = { familyName: '', homeNurseryId: 'blue', canManage: true, nurseries: [{ id: 'blue', displayName: 'Blue room', online: true }], accounts: true, signsInWith: null as string | null, newConnections: [] as unknown[] }

const stub = async (page: Page, list: Partial<Omit<typeof IN_FAMILY, 'accounts'> & { accounts?: boolean }> = {}) => {
  for (const path of ['media-token', 'family-devices', 'family-invites', 'connection-ticket', 'connection-check']) {
    await page.route(`**/${path}`, route => route.fulfill({ status: 503, json: { error: 'down' } }))
  }
  await page.route('**/nurseries', route => route.fulfill({ json: { ...IN_FAMILY, ...list } }))
  await page.route('**/account-sign-in', route => route.request().method() === 'GET'
    ? route.fulfill({ json: { providers: ['google'] } })
    : route.fulfill({ json: { status: 'started', url: 'https://accounts.google.com/o/oauth2/v2/auth?state=x' } }))
  // The provider sends the browser straight back, as the callback would.
  await page.route('https://accounts.google.com/**', route => route.fulfill({
    contentType: 'text/html', body: `<script>location.replace(${JSON.stringify(new URL('/sign-in/?back=1#c=once', page.url()).href)})</script>`
  }))
}
const seed = (page: Page, items: Record<string, unknown>) => page.addInitScript(items => {
  if (localStorage.getItem('seeded')) return
  for (const [key, value] of Object.entries(items)) localStorage.setItem(key, JSON.stringify(value))
  localStorage.setItem('seeded', '1')
}, items)
const fits = async (page: Page) => expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0)

test.use({ serviceWorkers: 'block', viewport: { width: 320, height: 568 } })

/** A browser that isn't a phone is asked first what it is for. */
const toLink = async (page: Page) => {
  await page.goto('/link/')
  await page.getByRole('button', { name: 'Watch a room' }).click()
}

test('a new browser signs in and shows the rooms, without a code', async ({ page }) => {
  await stub(page)
  await page.route('**/account-sign-in/finish', route => route.fulfill({ json: { status: 'signed_in', credential: { ...PARENT, deviceId: 'new' }, memberName: 'Sam' } }))
  await toLink(page)
  await page.getByRole('button', { name: 'Sign in with Google' }).click()
  await expect(page.getByRole('heading', { name: 'Signed in as Sam' })).toBeVisible()
  expect(page.url()).not.toContain('once')
  await fits(page)
  expect(await page.evaluate(key => localStorage.getItem(key), PENDING)).toBeNull()
  await page.getByRole('link', { name: 'Watch my rooms' }).click()
  await expect(page.getByRole('button', { name: 'More' })).toBeVisible()
})

test('the address keeps nothing of a sign-in, also what shouldn’t be there', async ({ page }) => {
  await stub(page)
  for (const left of ['?state=secret&code=secret#e=failed', '?state=secret&code=secret', '?back=1#e=cancelled']) {
    await page.goto(`/sign-in/${left}`)
    await expect.poll(() => page.url()).not.toMatch(/[?#]/)
    expect(JSON.stringify(await page.evaluate(() => history.state))).not.toContain('secret')
    if (left.includes('#')) await expect(page.getByRole('heading')).toBeVisible()
  }
})

test('codes still work while nobody can say whether signing in is offered', async ({ page }) => {
  await stub(page)
  await page.route('**/account-sign-in', route => route.fulfill({ status: 503, json: { error: 'down' } }))
  await toLink(page)
  await expect(page.getByRole('heading', { name: 'Link this phone' })).toBeVisible()
  await expect(page.getByTestId('link-sign-in')).toHaveCount(0)
})

test('nothing about accounts shows while signing in isn’t set up', async ({ page }) => {
  await stub(page, { accounts: undefined })
  await page.route('**/account-sign-in', route => route.fulfill({ json: { providers: [] } }))
  const asked: string[] = []
  page.on('request', request => { if (new URL(request.url()).pathname === '/account') asked.push(request.method()) })
  const offered = page.waitForResponse('**/account-sign-in')
  await toLink(page)
  await offered
  await expect(page.getByTestId('link-sign-in')).toHaveCount(0)
  await page.evaluate(([key, value]) => localStorage.setItem(key, value), [KEY, JSON.stringify(PARENT)])
  await page.goto('/monitor/')
  await page.getByRole('button', { name: 'More' }).click()
  await expect(page.getByRole('button', { name: /^People and invitations/ })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Leave this family' })).toBeVisible()
  await expect(page.getByRole('button', { name: /^Account/ })).toHaveCount(0)
  await expect(page.getByTestId('new-connection')).toHaveCount(0)
  expect(asked).toEqual([])
})

test('a linked phone connects an account from its menu, and stays linked', async ({ page }) => {
  await stub(page)
  await seed(page, { [KEY]: PARENT })
  await page.route('**/account', route => route.fulfill({ json: { providers: ['google'], connected: null, devices: [] } }))
  await page.route('**/account-sign-in/finish', route => route.fulfill({ json: { status: 'connected' } }))
  await page.goto('/monitor/')
  await page.getByRole('button', { name: 'More' }).click()
  await page.getByRole('button', { name: /^Account/ }).click()
  await page.getByRole('button', { name: 'Connect Google' }).click()
  await expect(page.getByRole('heading', { name: 'Google is connected' })).toBeVisible()
  await fits(page)
  expect(JSON.parse(await page.evaluate(key => localStorage.getItem(key)!, KEY))).toMatchObject({ deviceId: 'phone' })
})

test('a connected phone signs out, and ends its access', async ({ page }) => {
  await stub(page, { signsInWith: 'google' })
  await seed(page, { [KEY]: PARENT })
  const ended: unknown[] = []
  await page.route('**/account', route => {
    ended.push(route.request().postDataJSON(), route.request().headers().authorization)
    return route.fulfill({ json: { memberStays: true } })
  })
  await page.goto('/monitor/')
  await page.getByRole('button', { name: 'More' }).click()
  await page.getByRole('button', { name: 'Sign out this phone' }).click()
  await page.getByRole('button', { name: 'Sign out', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Link this phone' })).toBeVisible()
  await expect.poll(() => ended).toEqual([expect.objectContaining({ action: 'sign_out' }), `Device phone.${PARENT.secret}`])
  expect(await page.evaluate(key => localStorage.getItem(key), KEY)).toBeNull()
})

test('a new connection is told on the watching page, and can be undone', async ({ page }) => {
  const list: Parameters<typeof stub>[1] = { newConnections: [{
    id: 7, provider: 'google', at: new Date().toISOString(), memberName: 'Alex', you: true, here: false, connected: true,
    letIn: [{ name: 'Alex', devices: ['New phone'], wholly: false, removable: true }],
    nurseries: [{ id: 'attic', name: 'Attic', added: true, removable: true }], roles: [{ name: 'Nana', role: 'admin' }],
    changes: [{ kind: 'member_removed', name: 'Uncle', to: null }]
  }] }
  await stub(page, list)
  await seed(page, { [KEY]: PARENT })
  const sent: unknown[] = []
  await page.route('**/account', route => {
    sent.push(route.request().postDataJSON())
    list.newConnections = []
    return route.fulfill({ json: { done: true, disconnected: true, stillLinked: [], nurseries: [], roles: [], noOwner: true } })
  })
  await page.goto('/monitor/')
  const notice = page.getByTestId('new-connection')
  await notice.getByRole('button', { name: 'Google was connected to you' }).click()
  await expect(notice).toContainText('It can link more phones')
  await expect(notice.getByTestId('undo-removes')).toContainText('New phone')
  await fits(page)
  // Its buttons can be reached on a phone held sideways too.
  await page.setViewportSize({ width: 568, height: 320 })
  await notice.getByLabel('Remove “Attic”').check()
  await notice.getByRole('button', { name: 'Undo it' }).click()
  await expect(notice).toContainText('has no owner now')
  await notice.getByRole('button', { name: 'OK' }).click()
  await expect(notice).toHaveCount(0)
  expect(sent).toEqual([expect.objectContaining({ action: 'undo', connectionId: 7, nurseryIds: ['attic'] })])
})

test('a nursery opened at the sign-in address stays a nursery', async ({ page }) => {
  await stub(page)
  await seed(page, { [KEY]: { ...PARENT, role: 'monitor' }, 'nightlight-settings': { version: 3, settings: { monitorEnabled: true, childLock: true } } })
  await page.goto('/sign-in/#c=once')
  await expect.poll(() => new URL(page.url()).pathname).toBe('/')
  expect(JSON.parse(await page.evaluate(key => localStorage.getItem(key)!, KEY))).toMatchObject({ role: 'monitor', deviceId: 'phone' })
})

test('what RiseLight stores can be read without being linked', async ({ page }) => {
  await page.goto('/privacy/')
  await expect(page.getByRole('heading', { name: 'What RiseLight stores' })).toBeVisible()
  await fits(page)
})
