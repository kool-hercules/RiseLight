import { expect, test, type Page } from './fixtures'
import { outOfReach } from './watching/sight'

// A phone that is in no family opens the code an iPad shows: who already watches
// elsewhere must not start a second family by accident, and whoever does start
// one names its room. The monitor API is stubbed.

test.use({ serviceWorkers: 'block', viewport: { width: 390, height: 664 } })

const KEY = 'riselight_riselight-monitor-credential-v1'
const CLAIM = 'q7Zt3LwXb0KcVnR5uYhE1sGdJfA9mPoT-2iWkUe8xNa'
const INVITE = 'H4yBv_6MjQrC1zDgSl7OpKtF0wIuXe3ZnTa9LmYbRc5'
const BOTH = `/monitor/?invite=${INVITE}&claim=${CLAIM}#nursery=Fox+nursery`
const LONG = 'Maximiliana-Alexandrina Montgomeryshire'

const stub = async (page: Page, { role = 'owner', names = ['Fox nursery'], down = false } = {}) => {
  const api = { redeemed: [] as string[], status: 'pending', ranOut: false, lost: false, secrets: [] as string[], renamed: [] as string[], renameFails: false, watched: 0, names }
  await page.route('**/media-token', route => { api.watched++; return route.fulfill({ status: 503, json: { error: 'No media in this test' } }) })
  for (const path of ['connection-ticket', 'connection-check', 'family-invites', 'family-devices']) {
    await page.route(`**/${path}`, route => route.fulfill({ status: 503, json: { error: 'down' } }))
  }
  await page.route('**/nurseries', route => down ? undefined : route.fulfill({ json: {
    familyName: '', homeNurseryId: 'room-0', canManage: role === 'owner', nurseries: api.names.map((displayName, i) => ({ id: `room-${i}`, displayName, online: true }))
  } }))
  await page.route('**/nurseries/room-0', route => {
    const { displayName } = route.request().postDataJSON() as { displayName: string }
    if (api.renameFails) return route.fulfill({ status: 503, json: { error: 'down' } })
    api.renamed.push(displayName)
    api.names = [displayName]
    return route.fulfill({ json: { nursery: { id: 'room-0', displayName } } })
  })
  await page.route('**/pairing-invites/redeem', route => {
    const { invite, deviceSecret } = route.request().postDataJSON() as { invite: string; deviceSecret: string }
    api.redeemed.push(invite)
    api.secrets.push(deviceSecret)
    if (api.lost) return route.abort()
    if (api.ranOut) return route.fulfill({ status: 410, json: { error: 'This invitation has expired. Ask for a new one.', reason: 'expired' } })
    return route.fulfill({ status: 202, json: { requestId: 'r1', fingerprint: '482 109', status: 'pending' } })
  })
  await page.route('**/pairing-requests/*', route => route.fulfill({ json: api.status === 'approved'
    ? { status: 'approved', credential: { deviceId: 'phone', secret: 's'.repeat(43), role, monitorId: 'room-0', householdId: 'new', displayName: 'Phone' } }
    : { status: api.status } }))
  return api
}
const heading = (page: Page, name: string) => page.getByRole('heading', { name })
const tap = (page: Page, name: string) => page.getByRole('button', { name, exact: true }).click()
const stored = (page: Page) => page.evaluate(key => localStorage.getItem(key), KEY)

test('a first family: No, the number, a name, and only then the room', async ({ page }) => {
  const api = await stub(page)
  await page.goto(BOTH)
  await expect(heading(page, 'Do you already watch a room with RiseLight?')).toBeVisible()
  expect(page.url()).not.toMatch(/invite|claim|nursery/)
  expect(api.redeemed).toEqual([])
  await tap(page, 'No, this is our first room')
  await expect(heading(page, 'Now look at the iPad')).toBeVisible()
  await expect(page.getByText('482 109')).toBeVisible()
  expect(api.redeemed).toEqual([INVITE])
  expect(await stored(page)).toBeNull()

  api.status = 'approved'
  await expect(heading(page, 'What do you call this room?')).toBeVisible()
  await expect(page.getByRole('textbox')).toHaveValue('')
  // Nothing plays or warns behind the question.
  expect(api.watched).toBe(0)
  api.renameFails = true
  await page.getByRole('textbox').fill(' Blue room ')
  await tap(page, 'Save and see the room')
  await expect(page.getByRole('alert')).toContainText('The name was not saved')
  api.renameFails = false
  await tap(page, 'Save and see the room')
  await expect(page.locator('.watch__strip')).toContainText('Blue room')
  expect(api.renamed).toEqual(['Blue room'])
  await expect.poll(() => api.watched).toBeGreaterThan(0)
})

test('the name can wait', async ({ page }) => {
  const api = await stub(page)
  api.status = 'approved'
  await page.goto(BOTH)
  await tap(page, 'No, this is our first room')
  await expect(heading(page, 'What do you call this room?')).toBeVisible()
  await tap(page, 'Not now')
  await expect.poll(() => api.watched).toBeGreaterThan(0)
  expect(api.renamed).toEqual([])
})

for (const [why, scene] of [
  ['it has a name already', { names: ['Blue room'] }],
  ['there are several rooms', { names: ['Fox nursery', 'Blue room'] }],
  ['this phone only watches', { role: 'viewer' }],
  ['the rooms don’t load', { down: true }]
] as const) {
  test(`nobody is asked for a name when ${why}`, async ({ page }) => {
    const api = await stub(page, scene as Parameters<typeof stub>[1])
    api.status = 'approved'
    await page.goto(BOTH)
    await tap(page, 'No, this is our first room')
    await expect.poll(() => api.watched, { timeout: 15_000 }).toBeGreaterThan(0)
    await expect(heading(page, 'What do you call this room?')).toHaveCount(0)
  })
}

test('a first room whose code has run out leads to the new code', async ({ page }) => {
  const api = await stub(page)
  api.ranOut = true
  await page.goto(BOTH)
  await tap(page, 'No, this is our first room')
  await expect(heading(page, 'That code ran out')).toBeVisible()
  await expect(page.getByTestId('code-ran-out')).toContainText('tap Set up baby monitor again')
  await expect(page.getByRole('button', { name: 'Scan the new code' })).toBeVisible()
  expect(await outOfReach(page, 'main')).toEqual([])
  expect(await stored(page)).toBeNull()
})

test('a first room whose request got no answer is asked for once more, as the same phone', async ({ page }) => {
  const api = await stub(page)
  api.lost = true
  await page.goto(BOTH)
  await tap(page, 'No, this is our first room')
  await expect(page.getByRole('alert')).toBeVisible()
  await expect(heading(page, 'Do you already watch a room with RiseLight?')).toBeVisible()
  api.lost = false
  await tap(page, 'No, this is our first room')
  await expect(heading(page, 'Now look at the iPad')).toBeVisible()
  // The server hands a request back only to the one who made it.
  expect(api.secrets[1]).toBe(api.secrets[0])
})

test('Yes uses nothing up, and leads to linking this phone', async ({ page }) => {
  const api = await stub(page)
  await page.goto(BOTH)
  await tap(page, 'Yes, I already use it')
  await expect(heading(page, 'This browser isn’t linked to a family')).toBeVisible()
  await tap(page, 'Back')
  await expect(heading(page, 'Do you already watch a room with RiseLight?')).toBeVisible()
  await tap(page, 'Yes, I already use it')
  await tap(page, 'Scan or type that code')
  await expect(page.getByTestId('link-phone')).toBeVisible()
  expect(api.redeemed).toEqual([])
  expect(await stored(page)).toBeNull()
})

test('an older iPad’s code for adding it says where to scan it, and how to start again', async ({ page }) => {
  const api = await stub(page)
  await page.goto(`/monitor/?claim=${CLAIM}#nursery=Fox+nursery`)
  await expect(heading(page, 'This browser isn’t linked to a family')).toBeVisible()
  // Not even the iPad's name: this phone has no rights.
  await expect(page.getByText('Fox')).toHaveCount(0)
  await tap(page, 'None of my phones work')
  await tap(page, 'Start again')
  await expect(page.getByText('On the iPad, open RiseLight')).toBeVisible()
  expect(api.redeemed).toEqual([])
})

test('starting again with a code for both starts at once', async ({ page }) => {
  const api = await stub(page)
  await page.goto(BOTH)
  await tap(page, 'Yes, I already use it')
  await tap(page, 'None of my phones work')
  await tap(page, 'Start again')
  await expect(heading(page, 'Now look at the iPad')).toBeVisible()
  expect(api.redeemed).toEqual([INVITE])
})

test('a request that was turned down says what to do next', async ({ page }) => {
  const api = await stub(page)
  await page.goto(BOTH)
  await tap(page, 'No, this is our first room')
  api.status = 'rejected'
  await expect(page.getByRole('alert')).toContainText('get a new code on it and scan that')
  await expect(page.getByRole('button', { name: 'Scan invitation QR' })).toBeVisible()
  expect(await stored(page)).toBeNull()
})

for (const viewport of [{ width: 390, height: 664 }, { width: 320, height: 568 }, { width: 770, height: 340 }, { width: 568, height: 320 }]) {
  for (const letters of [1, 1.35]) {
    test(`everything is in reach, ${viewport.width}x${viewport.height}, letters x${letters}`, async ({ page }) => {
      await page.setViewportSize(viewport)
      const api = await stub(page)
      const inReach = async (): Promise<void> => { expect(await outOfReach(page, 'main')).toEqual([]) }
      await page.goto(`/monitor/?invite=${INVITE}#nursery=${encodeURIComponent(LONG)}`)
      await page.evaluate(size => { document.documentElement.style.fontSize = `${size * 100}%` }, letters)
      await expect(heading(page, `Link to ${LONG}?`)).toBeVisible()
      await inReach()
      await page.goto('about:blank')
      await page.goto(BOTH)
      await page.evaluate(size => { document.documentElement.style.fontSize = `${size * 100}%` }, letters)
      await expect(heading(page, 'Do you already watch a room with RiseLight?')).toBeVisible()
      await inReach()
      await tap(page, 'Yes, I already use it')
      await expect(page.getByTestId('not-linked')).toBeVisible()
      await inReach()
      await tap(page, 'None of my phones work')
      await inReach()
      await tap(page, 'Start again')
      await expect(page.getByText('482 109')).toBeVisible()
      await inReach()
      api.status = 'approved'
      await expect(page.getByTestId('name-room')).toBeVisible()
      await page.getByRole('textbox').fill('Blue room')
      await inReach()
    })
  }
}
