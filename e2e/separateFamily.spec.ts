import { expect, test, type Page } from './fixtures'
import { seedReturningParent } from './helpers'
import { outOfReach } from './watching/sight'

// Nobody ends up in a second family, or loses a room, without being told. The
// monitor API is stubbed; no media here.

test.use({ serviceWorkers: 'block', viewport: { width: 390, height: 844 } })

const KEY = 'riselight_riselight-monitor-credential-v1'
const INVITE = 'i'.repeat(43)
const LINK = `/monitor/?invite=${INVITE}#nursery=Fox%20nursery`
const PHONE = { deviceId: 'phone', secret: 's'.repeat(43), role: 'owner', monitorId: 'leo', householdId: 'home', displayName: 'Phone' }
const OTHER = { ...PHONE, deviceId: 'phone-again', role: 'viewer', monitorId: 'fox', householdId: 'second-home' }
const rooms = [{ id: 'leo', displayName: 'Leo’s room', online: true }, { id: 'maya', displayName: 'Maya’s room', online: true }]

const stub = async (page: Page, { credential = PHONE as typeof PHONE | null, names = true as boolean | string[] } = {}) => {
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
    ? route.fulfill({ json: { familyName: '', homeNurseryId: 'leo', canManage: true, nurseries: Array.isArray(names) ? names.map((displayName, i) => ({ id: `room-${i}`, displayName, online: true })) : rooms } })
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

const askToLeave = async (page: Page): Promise<void> => {
  await page.getByRole('button', { name: 'More' }).click()
  await page.getByRole('button', { name: 'Leave this family' }).click()
}

test('leaving names the rooms this phone will stop showing', async ({ page }) => {
  await stub(page)
  await page.goto('/monitor/')
  await askToLeave(page)
  const leave = page.getByRole('group', { name: 'Leave this family' })
  await expect(leave).toContainText('This phone will stop showing Leo’s room and Maya’s room.')
  await leave.getByRole('button', { name: 'Cancel' }).click()
  expect(await stored(page)).toBe('phone')
})

test('a phone that was signed out finds the way back where it wanted to scan', async ({ page }) => {
  await stub(page)
  await page.route('**/nurseries', route => route.fulfill({ status: 401, json: { error: 'Device authorization failed' } }))
  await page.goto('/monitor/')
  await page.getByRole('button', { name: 'More' }).click()
  await page.getByRole('button', { name: /Scan an iPad’s code/ }).click()
  const add = page.getByTestId('add-instead')
  await add.getByRole('button', { name: 'Link this phone again' }).click({ timeout: 15_000 })
  await expect(page.getByTestId('link-phone')).toBeVisible()
  expect(await stored(page)).toBeNull()
})

test('a phone the server lets in after all keeps its link, and opens its rooms from the same button', async ({ page }) => {
  await stub(page)
  let asked = 0
  await page.route('**/media-token', route => ++asked === 1 ? route.fulfill({ status: 401, json: { error: 'Device authorization failed' } }) : route.fallback())
  await page.goto('/monitor/')
  await page.getByRole('button', { name: 'Link this phone again' }).click()
  await expect(page.getByTestId('signed-out')).toHaveCount(0)
  await expect.poll(() => asked).toBeGreaterThan(1)
  expect(await stored(page)).toBe('phone')
})

test('an invitation opened on a phone whose access has ended links it again', async ({ page }) => {
  const api = await stub(page)
  const isOld = (headers: Record<string, string>) => headers.authorization?.includes(`${PHONE.deviceId}.`) ?? false
  await page.route(/\/(media-token|nurseries)$/, route => isOld(route.request().headers())
    ? route.fulfill({ status: 401, json: { error: 'Device authorization failed' } }) : route.fallback())
  await page.goto(`/join/#i=${'t'.repeat(43)}&t=device`)
  await page.getByLabel('Name for this phone').fill('Phone', { timeout: 15_000 })
  expect(await stored(page)).toBe('phone')
  api.status = { status: 'approved', credential: OTHER }
  await page.getByRole('button', { name: 'Add this phone' }).click()
  await expect(page.getByRole('heading', { name: 'You’re in' })).toBeVisible({ timeout: 15_000 })
  expect(await stored(page)).toBe('phone-again')
  await page.getByRole('link', { name: 'Watch the nursery' }).click()
  await expect(page.getByRole('button', { name: 'More' })).toBeVisible()
  await expect(page.getByTestId('signed-out')).toHaveCount(0)
})

test('an invitation opened while the server does not answer says so, and can be tried again', async ({ page }) => {
  await stub(page, { names: false })
  await page.goto(`/join/#i=${'t'.repeat(43)}&t=device`)
  await expect(page.getByRole('heading', { name: 'Couldn’t check this phone’s access' })).toBeVisible()
  await expect(page.getByText('already in a family')).toHaveCount(0)
  await page.route('**/nurseries', route => route.fulfill({ status: 401, json: { error: 'Device authorization failed' } }))
  await page.getByRole('button', { name: 'Try again' }).click()
  await expect(page.getByRole('heading', { name: 'Checking this phone’s access…' })).toBeVisible()
  await expect(page.getByText('This phone’s old link has ended. The new one replaces it.')).toBeVisible({ timeout: 15_000 })
  expect(await stored(page)).toBe('phone')
})

const CLAIM_LINK = `/monitor/?claim=${'c'.repeat(43)}`
test('a signed-out phone that opens an iPad’s code hears that first, and is never sent to scan', async ({ page }) => {
  await stub(page)
  await page.route('**/nurseries', route => route.fulfill({ status: 401, json: { error: 'Device authorization failed' } }))
  const said: string[] = []
  await page.exposeFunction('said', (text: string) => { said.push(text) })
  await page.addInitScript(() => {
    new MutationObserver(() => { (window as unknown as { said: (text: string) => void }).said(document.body?.innerText ?? '') })
      .observe(document, { subtree: true, childList: true, characterData: true })
  })
  await page.goto(CLAIM_LINK)
  await expect(page.getByTestId('claim-checking')).toContainText('Checking this phone’s access…')
  await expect(page.getByTestId('signed-out')).toContainText('This phone was signed out', { timeout: 15_000 })
  await expect(page.getByTestId('claim-checking')).toHaveCount(0)
  expect(said.length).toBeGreaterThan(0)
  expect(said.filter(text => text.includes('Scan the iPad again'))).toEqual([])
  await page.getByRole('button', { name: 'Link this phone again' }).click()
  await expect(page.getByTestId('link-phone')).toBeVisible()
})

test('a phone refused once by a passing fault is still told to scan the iPad’s code', async ({ page }) => {
  await stub(page)
  let looks = 0
  await page.route('**/nurseries', route => ++looks < 3 ? route.fulfill({ status: 401, json: { error: 'Device authorization failed' } }) : route.fallback())
  await page.goto(CLAIM_LINK)
  await expect(page.getByTestId('claim-checking')).toBeVisible()
  await expect(page.getByTestId('claim-opened')).toContainText('Scan the iPad again from here', { timeout: 15_000 })
})

test('leaving still warns when the names cannot be loaded', async ({ page }) => {
  await stub(page, { names: false })
  await page.goto('/monitor/')
  await askToLeave(page)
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
  await expect(add.getByRole('heading', { name: 'Scan the iPad’s code' })).toBeVisible()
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
  await askToLeave(page)
  await expect(refused(page)).toHaveCount(0)
  await page.getByRole('button', { name: 'Leave', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Link to Fox nursery?' })).toBeVisible()
  expect(api.redeemed).toBe(0)

  api.status = { status: 'approved', credential: OTHER }
  await page.getByRole('button', { name: 'Link to Fox nursery' }).click()
  await expect(page.getByRole('button', { name: 'More' })).toBeVisible()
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

for (const way of ['Leave', 'Link this phone again']) {
  test(`an old tab cannot drop the family another tab joined: ${way}`, async ({ page }) => {
    await stub(page)
    const removed = way !== 'Leave'
    // The first family has removed this phone; the second has not.
    if (removed) {
      await page.route('**/media-token', route => route.request().headers().authorization?.includes(PHONE.deviceId + '.')
        ? route.fulfill({ status: 403, json: { error: 'Device access was revoked' } })
        : route.fulfill({ status: 503, json: { error: 'No media in this test' } }))
      await page.route('**/nurseries', route => route.request().headers().authorization?.includes(PHONE.deviceId + '.')
        ? route.fulfill({ status: 401, json: { error: 'Device authorization failed' } })
        : route.fallback())
    }
    await page.goto('/monitor/')
    // The page has read the first family by now.
    await expect(page.getByRole('button', { name: removed ? way : 'More' })).toBeVisible()
    await page.evaluate(([key, value]) => localStorage.setItem(key, value), [KEY, JSON.stringify(OTHER)])
    if (!removed) await askToLeave(page)
    await page.getByRole('button', { name: way, exact: true }).click()

    const moved = page.getByRole('group', { name: 'You’re in another family now' })
    await expect(moved).toContainText('You haven’t left it', { timeout: 15_000 })
    expect(await stored(page)).toBe('phone-again')
    await moved.getByRole('button', { name: 'OK' }).click()
    await expect(moved).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'More' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Link this phone again' })).toHaveCount(0)
  })
}

test('an old tab showing two rooms goes over to the family another tab joined', async ({ page }) => {
  await stub(page)
  const isNew = (headers: Record<string, string>) => headers.authorization?.includes(`${OTHER.deviceId}.`) ?? false
  const fox = { id: 'fox', displayName: 'Fox nursery', online: true }
  await page.route('**/nurseries', route => isNew(route.request().headers())
    ? route.fulfill({ json: { familyName: '', homeNurseryId: 'fox', canManage: false, nurseries: [fox] } })
    : route.fallback())
  const asked: (string | undefined)[] = []
  await page.route('**/media-token', route => {
    if (isNew(route.request().headers())) asked.push((route.request().postDataJSON() as { nurseryId?: string }).nurseryId)
    return route.fallback()
  })
  await page.goto('/monitor/')
  await page.getByRole('button', { name: 'See both rooms' }).click()
  await expect(page.getByRole('region', { name: 'Maya’s room' })).toBeVisible()
  await page.evaluate(([key, value]) => localStorage.setItem(key, value), [KEY, JSON.stringify(OTHER)])
  await askToLeave(page)
  await page.getByRole('button', { name: 'Leave', exact: true }).click()

  await expect(page.getByRole('group', { name: 'You’re in another family now' })).toBeVisible()
  await expect(page.getByRole('region', { name: /Leo|Maya/ })).toHaveCount(0)
  await expect(page.getByText(/Leo|Maya/)).toHaveCount(0)
  await expect.poll(() => asked.length).toBeGreaterThan(0)
  // The old family's rooms are never asked for in the new one's name.
  expect(asked.filter(id => id === 'leo' || id === 'maya')).toEqual([])
  expect(await stored(page)).toBe('phone-again')
  await page.reload()
  await expect(page.getByRole('button', { name: 'More' })).toBeVisible()
  await expect(page.getByText(/Leo|Maya/)).toHaveCount(0)
})

for (const viewport of [{ width: 844, height: 390 }, { width: 320, height: 568 }]) {
  test(`ten long room names never push the buttons off a ${viewport.width}x${viewport.height} screen`, async ({ page }) => {
    await page.setViewportSize(viewport)
    await stub(page, { names: Array.from({ length: 10 }, (_, i) => `${'WM'.repeat(15)} NUMBER ${i}`) })
    await page.goto(LINK)
    const reachable = async (group: ReturnType<typeof refused>, names: string[]) => {
      for (const name of names) await expect(group.getByRole('button', { name })).toBeInViewport({ ratio: 1 })
      const last = group.getByText('NUMBER 9')
      await expect(last).toBeAttached()
      const text = group.locator('.monitor-leave__text')
      expect(await text.evaluate(element => { element.scrollTop = 9999; return element.scrollTop })).toBeGreaterThan(0)
    }
    await reachable(refused(page), ['Add this iPad to my family instead', 'Not now'])
    await askToLeave(page)
    await reachable(page.getByRole('group', { name: 'Leave this family' }), ['Leave', 'Cancel'])
  })
}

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

const CLAIM = 'q7Zt3LwXb0KcVnR5uYhE1sGdJfA9mPoT-2iWkUe8xNa'
for (const [kind, link] of [['its code', `/monitor/?claim=${CLAIM}`], ['its code for phones and iPads', `/monitor/?invite=${INVITE}&claim=${CLAIM}#nursery=Fox+nursery`]] as const) {
  test(`an iPad’s link opened in a family adds nothing, and leads to the scanner: ${kind}`, async ({ page }) => {
    const api = await stub(page)
    await page.goto(link)
    const card = page.getByRole('group', { name: 'Scan the iPad again from here' })
    await expect(card).toContainText('Did someone send you this link? Ignore it.')
    await expect(refused(page)).toHaveCount(0)
    expect(page.url()).not.toContain(CLAIM)
    expect(page.url()).not.toContain(INVITE)
    await card.getByRole('button', { name: 'Scan the iPad’s code' }).click()
    await expect(page.getByTestId('add-instead').getByRole('heading', { name: 'Scan the iPad’s code' })).toBeVisible()
    expect(api.redeemed).toBe(0)
  })

  test(`someone who may not add an iPad is told who can: ${kind}`, async ({ page }) => {
    await stub(page, { credential: { ...PHONE, role: 'viewer' } })
    await page.goto(link)
    const card = page.getByRole('group', { name: 'This phone can’t add an iPad' })
    await expect(card).toContainText('Ask the person who set up RiseLight, or another admin')
    await card.getByRole('button', { name: 'Back to my rooms' }).click()
    await expect(card).toHaveCount(0)
    await expect(refused(page)).toHaveCount(0)
  })
}

test('a phone in no family learns nothing from an iPad’s code but where to scan it', async ({ page }) => {
  await stub(page, { credential: null })
  await page.goto(`/monitor/?claim=${CLAIM}`)
  await expect(page.getByTestId('not-linked')).toContainText('Scan the iPad’s code with what you already watch on')
  expect(page.url()).not.toContain(CLAIM)
})

const IPAD = { ...PHONE, deviceId: 'ipad', role: 'monitor', monitorId: 'fox', householdId: 'own', displayName: 'Nursery device' }
const LONG = 'Maximiliana-Alexandrina Montgomeryshire'
for (const [device, viewport] of [['iPad', { width: 820, height: 1180 }], ['iPad on its side', { width: 1180, height: 820 }], ['small phone', { width: 320, height: 568 }]] as const) {
  const openNurseries = async (page: Page, answer?: () => Promise<unknown>) => {
    await page.setViewportSize(viewport)
    await seedReturningParent(page)
    await stub(page, { credential: IPAD })
    await answer?.()
    await page.goto('/')
    await expect(page.locator('[aria-label^="Hold for 2 seconds"]')).toBeAttached()
    await page.mouse.click(viewport.width / 2, viewport.height / 2)
    await page.getByRole('button', { name: 'Settings' }).click()
    const dialog = page.getByRole('dialog', { name: 'Settings' })
    await dialog.locator('[data-section="nurseries"]').click()
    return dialog
  }

  test(`the nursery says who asks for which room, and that nothing has changed yet: ${device}`, async ({ page }) => {
    const pending = { id: 'r1', nurseryName: LONG, fingerprint: '482 109', replaces: true, familyName: 'Our family', requestedBy: 'Parent iPhone', approvedHere: false }
    const dialog = await openNurseries(page)
    await page.route('**/nursery-claims**', route => {
      if (route.request().method() === 'POST' && route.request().url().endsWith('/r1')) {
        pending.approvedHere = true
        return route.fulfill({ json: { status: 'confirm' } })
      }
      return route.request().method() === 'POST'
        ? route.fulfill({ status: 201, json: { claim: 'c', qrPayload: 'https://riselight.example/monitor/?claim=c', expiresAt: '', expiresInSeconds: 300 } })
        : route.fulfill({ json: { householdId: 'own', familyName: '', nursery: { id: 'fox', displayName: 'Fox nursery' }, pending } })
    })
    await dialog.getByRole('button', { name: 'Add to an existing family' }).click()
    const join = dialog.getByTestId('join-family')
    await expect(join).toContainText(`Use this iPad for ${LONG}?`)
    await expect(join).toContainText('Asked by Parent iPhone, in “Our family”.')
    await expect(join).toContainText('It takes the place of the device there now.')
    expect(await outOfReach(page, '[data-testid=join-family]')).toEqual([])
    await join.getByRole('button', { name: 'Approve' }).click()
    await expect(join).toContainText('Now confirm on Parent iPhone')
    await expect(join).toContainText('Nothing has changed yet.')
    expect(await outOfReach(page, '[data-testid=join-family]')).toEqual([])
    expect(await stored(page)).toBe('ipad')
  })

  test(`a browser that was replaced says so, and takes nothing back by itself: ${device}`, async ({ page }) => {
    await page.route('**/monitor-bootstrap', route => route.fulfill({ status: 201, json: { credential: { ...IPAD, deviceId: 'ipad-again' }, monitor: { id: 'new', displayName: 'Nursery' } } }))
    let codes = 0
    const dialog = await openNurseries(page, () => page.route('**/nursery-claims**', route => {
      if (route.request().headers().authorization?.includes('ipad-again') === false) return route.fulfill({ status: 401, json: { error: 'Device authorization failed' } })
      if (route.request().method() !== 'POST') return route.fulfill({ json: { householdId: 'own', familyName: '', nursery: { id: 'fox', displayName: 'Nursery' }, pending: null } })
      codes++
      return route.fulfill({ status: 201, json: { claim: 'c', qrPayload: 'https://riselight.example/monitor/?claim=c', expiresAt: '', expiresInSeconds: 300 } })
    }))
    const gone = dialog.getByTestId('set-up-again')
    await expect(gone).toContainText('This browser no longer sends')
    expect(await outOfReach(page, '[data-testid=set-up-again]')).toEqual([])
    expect(await stored(page)).toBe('ipad')
    await gone.getByRole('button', { name: 'Use this one instead' }).click()
    await expect(dialog.getByAltText('One-time code for adding this nursery')).toBeVisible()
    expect(codes).toBe(1)
    await expect(gone).toHaveCount(0)
  })
}
