// With one key set, as always so far, everything that uses it answers as it did
// before keys could be replaced, and asks the database as often. The numbers
// and answers below were written by this same file on the code from before.
// Runs only when MONITOR_TEST_DATABASE_URL points at a disposable database.
import { createHmac } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

vi.mock('livekit-server-sdk', async original => ({
  ...await original<typeof import('livekit-server-sdk')>(),
  RoomServiceClient: class {
    listParticipants = async () => []
    listRooms = async () => []
    deleteRoom = async () => undefined
  }
}))

import { runScheduled } from '../netlify/functions/expire-sitters'
import familyInvites from '../netlify/functions/family-invites'
import mediaToken from '../netlify/functions/media-token'
import bootstrap from '../netlify/functions/monitor-bootstrap'
import nurseries from '../netlify/functions/nurseries'
import nurseryClaims from '../netlify/functions/nursery-claims'
import pairingInvites from '../netlify/functions/pairing-invites'
import redeem from '../netlify/functions/pairing-redeem'
import pairingRequests from '../netlify/functions/pairing-requests'
import signInStart from '../netlify/functions/sign-in-start'
import { useMarksForTests } from '../netlify/functions/_lib/familyMark'
import { useStartForTests } from '../netlify/functions/_lib/newDevices'
import { randomSecret } from '../utils/monitorSecurity'
import { ask, familyOnPostgres } from './helpers/familyOnPostgres'
import { fakeMarks } from './helpers/fakeMarks'

vi.setConfig({ testTimeout: 20_000 })

const url = process.env.MONITOR_TEST_DATABASE_URL
/** Two ways in which somebody may have made theirs. */
const KEYS = ['integration-test-pepper-with-enough-entropy', `riselight_${'0123456789abcdef'.repeat(4)}`]

const UUID = /^[0-9a-f-]{36}$/
/** Names of fields and plain words stay; whatever is new each time does not. */
const shape = (value: unknown, field = ''): unknown => {
  if (Array.isArray(value)) return value.map(item => shape(item))
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [UUID.test(key) ? 'id' : key, shape(item, key)]))
  if (typeof value !== 'string' || ['error', 'status', 'reason', 'role', 'kind', 'displayName', 'nurseryName', 'inviterName'].includes(field)) return value
  return '…'
}

for (const KEY of KEYS) describe.skipIf(!url)(`with one credential key like ${KEY.slice(0, 12)}…`, () => {
  let db: Awaited<ReturnType<typeof familyOnPostgres>>
  beforeAll(async () => {
    useStartForTests('infinity')
    for (const [name, value] of Object.entries({
      CREDENTIAL_PEPPER: KEY, LIVEKIT_URL: 'wss://riselight-test.livekit.cloud', LIVEKIT_API_KEY: 'test-key',
      LIVEKIT_API_SECRET: 'test-secret-that-is-long-enough-for-hmac', URL: 'https://riselight.test', GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 'secret'
    })) vi.stubEnv(name, value)
    useMarksForTests(fakeMarks())
    db = await familyOnPostgres(url!)
  })
  afterAll(async () => {
    useMarksForTests(null)
    vi.unstubAllEnvs()
    await db.close()
  })

  it('answers the same, with as many visits to the database', async () => {
    const home = await db.addFamily('Maya', 'Leo')
    const [ipad] = home.rooms
    const owner = await db.addMember(home, 'owner')
    const sitter = await db.addMember(home, 'sitter', new Date(Date.now() + 3_600_000).toISOString())
    const gone = await db.addMember(home, 'caregiver')
    await db.sql('update devices set revoked_at = now() where id = $1', [gone.deviceId])

    const seen: Record<string, string> = {}
    const note = async (what: string, ...asked: Parameters<typeof ask>) => {
      db.visits.mockClear()
      const answer = await ask(...asked)
      seen[what] = `${answer.status}, ${db.visits.mock.calls.length} visits ${JSON.stringify(shape(answer.body))}`
      return answer.body
    }
    await note('iPad, token', mediaToken, '/media-token', { as: ipad.camera, body: {} })
    await note('phone, token', mediaToken, '/media-token', { as: owner, body: { nurseryId: home.rooms[1].id } })
    await note('sitter, token', mediaToken, '/media-token', { as: sitter, body: {} })
    await note('wrong secret', mediaToken, '/media-token', { as: { ...owner, secret: randomSecret() }, body: {} })
    await note('wrong secret, iPad', mediaToken, '/media-token', { as: { ...ipad.camera, secret: randomSecret() }, body: {} })
    await note('unknown device', mediaToken, '/media-token', { as: { deviceId: crypto.randomUUID(), secret: owner.secret }, body: {} })
    await note('removed phone', mediaToken, '/media-token', { as: gone, body: {} })
    const { pass } = await note('list', nurseries, '/nurseries', { as: owner })
    await note('list with a pass', nurseries, '/nurseries', { as: owner, headers: { 'x-riselight-pass': pass } })

    const made = await note('new family', bootstrap, '/monitor-bootstrap', { body: {} })
    const { claim } = await note('claim code', nurseryClaims, '/nursery-claims', { as: made.credential, body: {} })
    await note('claim used', nurseryClaims, '/nursery-claims/redeem', { as: owner, body: { claim, displayName: 'Attic' } })
    await note('claim used again', nurseryClaims, '/nursery-claims/redeem', { as: owner, body: { claim, displayName: 'Attic' } })

    const { invite } = await note('code', pairingInvites, '/pairing-invites', { as: ipad.camera, body: {} })
    const deviceSecret = randomSecret()
    const joining = { invite, deviceSecret, deviceName: 'Nana' }
    const { requestId } = await note('code used', redeem, '/pairing-invites/redeem', { body: joining })
    await note('code used again', redeem, '/pairing-invites/redeem', { body: joining })
    await note('code used by another', redeem, '/pairing-invites/redeem', { body: { ...joining, deviceSecret: randomSecret() } })
    const waiting = { headers: { 'x-pairing-device-secret': deviceSecret } }
    await note('waiting', pairingRequests, `/pairing-requests/${requestId}`, waiting)
    await note('waiting, wrong secret', pairingRequests, `/pairing-requests/${requestId}`, { headers: { 'x-pairing-device-secret': randomSecret() } })
    await note('approved', pairingRequests, `/pairing-requests/${requestId}`, { as: ipad.camera, body: { action: 'approve' } })
    const { credential } = await note('let in', pairingRequests, `/pairing-requests/${requestId}`, waiting)
    await note('new phone, token', mediaToken, '/media-token', { as: credential, body: {} })

    const sent = await note('invitation', familyInvites, '/family-invites', { as: owner, body: { kind: 'member', role: 'caregiver' } })
    await note('invitation by its code', redeem, '/pairing-invites/redeem', { body: { code: sent.code, deviceSecret: randomSecret(), deviceName: 'Opa' } })
    await note('unknown invitation', redeem, '/pairing-invites/redeem', { body: { ...joining, invite: randomSecret() } })
    await note('sign-in begun', signInStart, '/account-sign-in', { body: { provider: 'google', deviceSecret: randomSecret() } })
    db.visits.mockClear()
    await runScheduled(new Date('2027-01-05T09:00:00Z'))
    seen['daily run'] = `${db.visits.mock.calls.length} visits`
    expect(seen).toMatchInlineSnapshot(`
      {
        "approved": "200, 4 visits {"status":"approved","deviceId":"…","role":"viewer"}",
        "claim code": "201, 4 visits {"claim":"…","qrPayload":"…","expiresAt":"…","expiresInSeconds":300}",
        "claim used": "202, 4 visits {"requestId":"…","fingerprint":"…","status":"pending"}",
        "claim used again": "202, 5 visits {"requestId":"…","fingerprint":"…","status":"pending","nurseryName":"Attic","replaces":false}",
        "code": "201, 3 visits {"invite":"…","qrPayload":"…","expiresAt":"…","expiresInSeconds":300}",
        "code used": "202, 2 visits {"requestId":"…","fingerprint":"…","status":"pending"}",
        "code used again": "202, 3 visits {"requestId":"…","fingerprint":"…","status":"pending"}",
        "code used by another": "410, 3 visits {"error":"This invitation was already used. Ask for a new one.","reason":"used"}",
        "daily run": "4 visits",
        "iPad, token": "200, 3 visits {"token":"…","wsUrl":"…","roomName":"…","role":"monitor","purpose":"…","nursery":{"id":"…","displayName":"Maya"},"nurseryCount":1}",
        "invitation": "201, 3 visits {"id":"…","kind":"member","link":"…","code":"…","expiresAt":"…"}",
        "invitation by its code": "202, 4 visits {"requestId":"…","fingerprint":"…","status":"pending","kind":"member","inviterName":"owner","expiresAt":"…"}",
        "let in": "200, 1 visits {"status":"approved","credential":{"deviceId":"…","secret":"…","role":"viewer","monitorId":"…","householdId":"…","displayName":"Nana"}}",
        "list": "200, 7 visits {"familyName":"…","homeNurseryId":"…","canManage":true,"accounts":true,"accessEndsInSeconds":null,"nurseries":[{"id":"…","displayName":"Maya","online":false,"lastSeenAt":"…","capture":null},{"id":"…","displayName":"Leo","online":false,"lastSeenAt":null,"capture":null}],"pass":"…"}",
        "list with a pass": "200, 0 visits {"presence":{"id":{"online":false,"lastSeenAt":null,"capture":null}},"accessEndsInSeconds":null,"pass":"…"}",
        "new family": "201, 2 visits {"credential":{"deviceId":"…","secret":"…","role":"monitor","monitorId":"…","householdId":"…","displayName":"Nursery device"},"monitor":{"id":"…","displayName":"Nursery"}}",
        "new phone, token": "200, 3 visits {"token":"…","wsUrl":"…","roomName":"…","role":"viewer","purpose":"…","nursery":{"id":"…","displayName":"Maya"},"nurseryCount":2}",
        "phone, token": "200, 3 visits {"token":"…","wsUrl":"…","roomName":"…","role":"owner","purpose":"…","nursery":{"id":"…","displayName":"Leo"},"nurseryCount":2}",
        "removed phone": "401, 1 visits {"error":"Device authorization failed"}",
        "sign-in begun": "201, 3 visits {"status":"started","url":"…"}",
        "sitter, token": "200, 3 visits {"token":"…","wsUrl":"…","roomName":"…","role":"viewer","purpose":"…","nursery":{"id":"…","displayName":"Maya"},"nurseryCount":2}",
        "unknown device": "401, 1 visits {"error":"Device authorization failed"}",
        "unknown invitation": "410, 3 visits {"error":"Invitation is expired or already used","reason":"unknown"}",
        "waiting": "200, 1 visits {"status":"pending"}",
        "waiting, wrong secret": "404, 1 visits {"error":"Pairing request not found"}",
        "wrong secret": "401, 1 visits {"error":"Device authorization failed"}",
        "wrong secret, iPad": "401, 1 visits {"error":"Device authorization failed"}",
      }
    `)
  })

  it('stores the same hashes', async () => {
    const home = await db.addFamily('Maya')
    const made = (await ask(bootstrap, '/monitor-bootstrap', { body: {} })).body.credential
    for (const { deviceId, secret } of [home.rooms[0].camera, made]) {
      const hash = createHmac('sha256', KEY).update(secret).digest('hex')
      for (let time = 0; time < 2; time++) {
        expect((await ask(mediaToken, '/media-token', { as: { deviceId, secret }, body: {} })).status).toBe(200)
        expect(await db.sql('select credential_hash from devices where id = $1', [deviceId])).toEqual([{ credential_hash: hash }])
      }
    }
  })
})
