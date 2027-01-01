import { expect, test, type Page } from './fixtures'

// What a phone says that has just joined a family, with the server played by the test.
const KEY = 'riselight_riselight-monitor-credential-v1'
const PARENT = { deviceId: 'phone', secret: 's'.repeat(43), role: 'owner', monitorId: 'blue', householdId: 'home', displayName: 'Phone' }
const UNTIL = `${new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10)}T17:00:00Z`
const DAY = new Date(UNTIL).toLocaleString('en-US', { month: 'long', day: 'numeric', timeZone: 'UTC' })
const person = (id: string, name: string, accessRole: string, more = {}) => ({
  id, displayName: `${name}’s iPhone`, role: accessRole === 'caregiver' ? 'viewer' : 'owner', lastSeenAt: null, online: false, current: false, revokedAt: null, canRevoke: true,
  memberId: name, memberName: name, canRemoveMember: true, accessRole, accessExpiresAt: null, nurseryNames: null, ...more
})
const NANA = { id: 5, kind: 'member_joined', at: new Date().toISOString(), name: 'Nana’s iPhone', person: 'Nana', role: 'caregiver', provider: null, by: 'Sam’s iPhone', here: false, gone: false, remove: { phone: 'nana' } }

const open = async (page: Page, list: Record<string, unknown> = {}) => {
  for (const path of ['media-token', 'family-invites', 'connection-ticket', 'connection-check', 'account-sign-in', 'nursery-claims']) {
    await page.route(`**/${path}`, route => route.fulfill({ status: 503, json: { error: 'down' } }))
  }
  await page.route('**/nurseries', route => route.fulfill({ json: {
    familyName: '', homeNurseryId: 'blue', canManage: true,
    nurseries: [{ id: 'blue', displayName: 'Blue room', online: true, removableFrom: UNTIL }, { id: 'attic', displayName: 'Attic', online: true }], ...list
  } }))
  await page.route('**/family-devices', route => route.fulfill({ json: { pending: [], devices: [
    person('phone', 'Sam', 'owner', { current: true, canRevoke: false, canRemoveMember: false }),
    person('alex', 'Alex', 'admin', { removableFrom: UNTIL, memberRemovableFrom: UNTIL }), person('nana', 'Nana', 'caregiver')
  ] } }))
  await page.addInitScript(([key, value]) => localStorage.setItem(key, value), [KEY, JSON.stringify(PARENT)])
  await page.goto('/monitor/')
}
const fits = async (page: Page) => expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0)

test.use({ serviceWorkers: 'block', viewport: { width: 320, height: 568 } })

test('a new phone says from when it can remove an older person or room, and asks nothing of the server', async ({ page }) => {
  const sent: string[] = []
  page.on('request', request => { if (request.method() === 'DELETE') sent.push(request.url()) })
  await open(page)
  await page.getByRole('button', { name: 'More' }).click()
  await page.getByRole('button', { name: /^People and invitations/ }).click()
  await page.getByRole('button', { name: 'Remove person: Alex' }).click()
  await expect(page.getByTestId('device-waits')).toContainText(DAY)
  await fits(page)
  await page.getByTestId('device-waits').getByRole('button', { name: 'OK' }).click()
  await page.getByRole('button', { name: 'Remove person: Nana' }).click()
  await expect(page.getByRole('button', { name: 'Yes, remove' })).toBeVisible()
  await page.reload()
  await page.getByRole('button', { name: 'More' }).click()
  await page.getByRole('button', { name: /^Rooms/ }).click()
  await page.getByRole('button', { name: 'Remove Blue room' }).click()
  await expect(page.getByTestId('device-waits')).toContainText(DAY)
  await fits(page)
  expect(sent).toEqual([])
})

test('a new phone in the family is told on the watching page, and can be removed there', async ({ page }) => {
  const list: Record<string, unknown> = { newAdditions: [NANA] }
  await open(page, list)
  const sent: string[] = []
  await page.route('**/family-devices/nana', route => {
    sent.push(route.request().method())
    list.newAdditions = []
    return route.fulfill({ json: { revoked: true, disconnected: true } })
  })
  await page.route('**/account', route => {
    sent.push(route.request().postDataJSON().action)
    return route.fulfill({ json: { done: true } })
  })
  const notice = page.getByTestId('new-device')
  await notice.getByRole('button', { name: '“Nana’s iPhone” was linked' }).click()
  await expect(notice).toContainText('It was let in on “Sam’s iPhone”')
  await fits(page)
  await notice.getByRole('button', { name: 'Remove it' }).click()
  await expect(notice).toHaveCount(0)
  expect(sent).toEqual(['DELETE', 'noted'])
})
