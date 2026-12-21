// End-to-end tests of the monitor API against a real Postgres: the migration,
// the plpgsql functions and every handler's SQL. Runs only when
// MONITOR_TEST_DATABASE_URL points at a disposable database (CI provides one).
// Requests use the same /route/:id URLs the app sends, as Netlify delivers them.
import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const liveKit = vi.hoisted(() => ({
  deleteRoom: vi.fn(async () => undefined),
  listParticipants: vi.fn(async () => [] as { identity: string }[])
}))

vi.mock('livekit-server-sdk', async original => ({
  ...await original<typeof import('livekit-server-sdk')>(),
  RoomServiceClient: class {
    deleteRoom = liveKit.deleteRoom
    listParticipants = liveKit.listParticipants
  }
}))

import { useQueryForTests } from '../netlify/functions/_lib/db'
import bootstrap from '../netlify/functions/monitor-bootstrap'
import invites from '../netlify/functions/pairing-invites'
import redeem from '../netlify/functions/pairing-redeem'
import requests from '../netlify/functions/pairing-requests'
import family from '../netlify/functions/family-devices'
import mediaToken from '../netlify/functions/media-token'
import { randomSecret } from '../utils/monitorSecurity'
import type { DeviceCredential } from '../types/monitor'

const url = process.env.MONITOR_TEST_DATABASE_URL
const schema = `monitor_test_${randomUUID().replace(/-/g, '')}`
let pool: pg.Pool
let ipCounter = 0

const context = () => ({ ip: `10.0.0.${++ipCounter % 250}` }) as never
const auth = (credential: DeviceCredential) => ({ authorization: `Device ${credential.deviceId}.${credential.secret}` })
const post = (path: string, body: unknown = {}, headers: Record<string, string> = {}) => new Request(`https://riselight.test${path}`, {
  method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...headers }
})
const roomOf = (token: string): string => {
  const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')) as { video: { room: string } }
  return claims.video.room
}

const newMonitor = async (): Promise<DeviceCredential> => {
  const response = await bootstrap(post('/monitor-bootstrap', { displayName: 'Nursery' }), context())
  expect(response.status).toBe(201)
  return (await response.json() as { credential: DeviceCredential }).credential
}

const requestAccess = async (approver: DeviceCredential, name: string) => {
  const inviteResponse = await invites(post('/pairing-invites', {}, auth(approver)), context())
  expect(inviteResponse.status).toBe(201)
  const { invite } = await inviteResponse.json() as { invite: string }
  const deviceSecret = randomSecret()
  const redeemed = await redeem(post('/pairing-invites/redeem', { invite, deviceName: name, deviceSecret }), context())
  expect(redeemed.status).toBe(202)
  const { requestId } = await redeemed.json() as { requestId: string }
  return { invite, requestId, deviceSecret }
}

const decide = (approver: DeviceCredential, requestId: string, action: 'approve' | 'reject') =>
  requests(post(`/pairing-requests/${requestId}`, { action }, auth(approver)), context())

const collect = async (requestId: string, deviceSecret: string): Promise<DeviceCredential> => {
  const response = await requests(new Request(`https://riselight.test/pairing-requests/${requestId}`, {
    headers: { 'x-pairing-device-secret': deviceSecret }
  }), context())
  const body = await response.json() as { status: string; credential?: DeviceCredential }
  expect(body.status).toBe('approved')
  return body.credential!
}

const pair = async (approver: DeviceCredential, name: string): Promise<DeviceCredential> => {
  const { requestId, deviceSecret } = await requestAccess(approver, name)
  expect((await decide(approver, requestId, 'approve')).status).toBe(200)
  return collect(requestId, deviceSecret)
}

const revoke = (actor: DeviceCredential, targetId: string) =>
  family(new Request(`https://riselight.test/family-devices/${targetId}`, { method: 'DELETE', headers: auth(actor) }), context())

const token = async (credential: DeviceCredential, purpose: 'audio' | 'video' = 'video') =>
  mediaToken(post('/media-token', { purpose }, auth(credential)), context())

describe.skipIf(!url)('monitor API on Postgres', () => {
  beforeAll(async () => {
    process.env.CREDENTIAL_PEPPER = 'integration-test-pepper-with-enough-entropy'
    process.env.LIVEKIT_URL = 'wss://riselight-test.livekit.cloud'
    process.env.LIVEKIT_API_KEY = 'test-key'
    process.env.LIVEKIT_API_SECRET = 'test-secret-that-is-long-enough-for-hmac'
    const admin = new pg.Client({ connectionString: url })
    await admin.connect()
    await admin.query(`create schema ${schema}`)
    await admin.query(`set search_path to ${schema}`)
    await admin.query(readFileSync('db/migrations/0001_live_monitor.sql', 'utf8'))
    await admin.end()
    pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}`, max: 8 })
    useQueryForTests(async (text, params) => (await pool.query(text, params)).rows)
  })

  afterAll(async () => {
    useQueryForTests(null)
    await pool?.query(`drop schema ${schema} cascade`)
    await pool?.end()
  })

  beforeEach(() => vi.clearAllMocks())

  it('pairs the first family device as owner and records when it was last seen', async () => {
    const monitor = await newMonitor()
    const owner = await pair(monitor, 'Parent iPhone')
    expect(owner.role).toBe('owner')

    expect((await token(owner)).status).toBe(200)
    const { rows } = await pool.query('select last_seen_at from devices where id = $1', [owner.deviceId])
    expect(rows[0].last_seen_at).not.toBeNull()
  })

  it('retires earlier unused invitations when a new one is created', async () => {
    const monitor = await newMonitor()
    const make = async () => (await (await invites(post('/pairing-invites', {}, auth(monitor)), context())).json() as { invite: string }).invite
    const tryRedeem = (invite: string) => redeem(post('/pairing-invites/redeem', {
      invite, deviceName: 'Phone', deviceSecret: randomSecret()
    }), context())

    const a = await make()
    const b = await make()
    expect((await tryRedeem(a)).status).toBe(410)
    expect((await tryRedeem(b)).status).toBe(202)
  })

  it('only retires invitations of the same household', async () => {
    const first = await newMonitor()
    const second = await newMonitor()
    const make = async (who: DeviceCredential) => (await (await invites(post('/pairing-invites', {}, auth(who)), context())).json() as { invite: string }).invite
    const a = await make(first)
    await make(second)
    const redeemed = await redeem(post('/pairing-invites/redeem', {
      invite: a, deviceName: 'Phone', deviceSecret: randomSecret()
    }), context())
    expect(redeemed.status).toBe(202)
  })

  it('leaves an already used invitation and its request alone when a new one is created', async () => {
    const monitor = await newMonitor()
    const { requestId } = await requestAccess(monitor, 'Mom iPhone')
    await invites(post('/pairing-invites', {}, auth(monitor)), context())
    const { rows } = await pool.query('select status::text as status from pairing_requests where id = $1', [requestId])
    expect(rows[0].status).toBe('pending')
  })

  it('returns the invitation lifetime as a duration as well as an absolute expiry', async () => {
    const monitor = await newMonitor()
    const response = await invites(post('/pairing-invites', {}, auth(monitor)), context())
    const body = await response.json() as { expiresAt: string; expiresInSeconds: number }
    expect(body.expiresInSeconds).toBe(300)
    expect(Date.parse(body.expiresAt) - Date.now()).toBeGreaterThan(290_000)
    expect(Date.parse(body.expiresAt) - Date.now()).toBeLessThanOrEqual(300_000)
  })

  it('lets an invitation be used exactly once, even when redeemed concurrently', async () => {
    const monitor = await newMonitor()
    const inviteResponse = await invites(post('/pairing-invites', {}, auth(monitor)), context())
    const { invite, qrPayload } = await inviteResponse.json() as { invite: string; qrPayload: string }
    expect(qrPayload).toBe(`https://riselight.test/monitor/?invite=${invite}`)
    const attempts = await Promise.all([1, 2, 3].map(() => redeem(post('/pairing-invites/redeem', {
      invite, deviceName: 'Phone', deviceSecret: randomSecret()
    }), context())))
    expect(attempts.map(response => response.status).sort()).toEqual([202, 410, 410])
  })

  it('rejects an expired invitation', async () => {
    const monitor = await newMonitor()
    const inviteResponse = await invites(post('/pairing-invites', {}, auth(monitor)), context())
    const { invite } = await inviteResponse.json() as { invite: string }
    await pool.query(`update pairing_invites set expires_at = now() - interval '1 second' where household_id = $1`, [monitor.householdId])
    const response = await redeem(post('/pairing-invites/redeem', { invite, deviceName: 'Phone', deviceSecret: randomSecret() }), context())
    expect(response.status).toBe(410)
  })

  it('caps the household at two family devices, including under concurrent approvals', async () => {
    const monitor = await newMonitor()
    await pair(monitor, 'Parent iPhone')
    const second = await requestAccess(monitor, 'Second phone')
    const third = await requestAccess(monitor, 'Third phone')
    const results = await Promise.all([decide(monitor, second.requestId, 'approve'), decide(monitor, third.requestId, 'approve')])
    expect(results.map(response => response.status).sort()).toEqual([200, 409])
    const { rows } = await pool.query(
      `select count(*)::int as count from devices where household_id = $1 and role <> 'monitor' and revoked_at is null`,
      [monitor.householdId]
    )
    expect(rows[0].count).toBe(2)
  })

  it('only lets the nursery or the owner approve devices', async () => {
    const monitor = await newMonitor()
    await pair(monitor, 'Parent iPhone')
    const viewer = await pair(monitor, 'Grandma iPad')
    expect(viewer.role).toBe('viewer')
    const pending = await requestAccess(monitor, 'Stranger')
    expect((await decide(viewer, pending.requestId, 'approve')).status).toBe(403)
  })

  it('does not let one household act on another', async () => {
    const mine = await newMonitor()
    const theirs = await newMonitor()
    const theirOwner = await pair(theirs, 'Their phone')
    const pending = await requestAccess(theirs, 'Their second phone')
    expect((await decide(mine, pending.requestId, 'approve')).status).toBe(404)
    expect((await revoke(mine, theirOwner.deviceId)).status).toBe(404)
  })

  it('revokes a device, rotates the room and closes the old one so the device cannot rejoin', async () => {
    const monitor = await newMonitor()
    const owner = await pair(monitor, 'Parent iPhone')
    const viewer = await pair(monitor, 'Grandma iPad')
    const before = roomOf((await (await token(owner)).json() as { token: string }).token)

    expect((await revoke(owner, viewer.deviceId)).status).toBe(200)
    expect(liveKit.deleteRoom).toHaveBeenCalledWith(before)

    // Both of the revoked device's connections are refused.
    expect((await token(viewer, 'video')).status).toBe(401)
    expect((await token(viewer, 'audio')).status).toBe(401)
    const after = roomOf((await (await token(owner)).json() as { token: string }).token)
    expect(after).not.toBe(before)
    const nursery = roomOf((await (await token(monitor)).json() as { token: string }).token)
    expect(nursery).toBe(after)
  })

  it('drops a revoked device from the nursery list and treats a repeat revoke as not found', async () => {
    const monitor = await newMonitor()
    const owner = await pair(monitor, 'Parent iPhone')
    const old = await pair(monitor, 'Old iPad')
    expect((await revoke(monitor, old.deviceId)).status).toBe(200)
    const response = await family(new Request('https://riselight.test/family-devices', { headers: auth(monitor) }), context())
    const body = await response.json() as { devices: { id: string }[] }
    expect(body.devices.map(device => device.id)).toEqual([owner.deviceId])
    expect((await revoke(monitor, old.deviceId)).status).toBe(404)
  })

  it('hands ownership to the next device when the owner is revoked', async () => {
    const monitor = await newMonitor()
    const owner = await pair(monitor, 'Lost phone')
    expect((await revoke(monitor, owner.deviceId)).status).toBe(200)
    const replacement = await pair(monitor, 'New phone')
    expect(replacement.role).toBe('owner')
  })

  it('never hands a credential to a request that was rejected', async () => {
    const monitor = await newMonitor()
    const { requestId, deviceSecret } = await requestAccess(monitor, 'Stranger')
    expect((await decide(monitor, requestId, 'reject')).status).toBe(200)
    const response = await requests(new Request(`https://riselight.test/pairing-requests/${requestId}`, {
      headers: { 'x-pairing-device-secret': deviceSecret }
    }), context())
    expect(await response.json()).toEqual({ status: 'rejected' })
    expect((await decide(monitor, requestId, 'approve')).status).toBe(404)
  })

  it('lists family devices and pending requests for the nursery', async () => {
    const monitor = await newMonitor()
    const owner = await pair(monitor, 'Parent iPhone')
    await requestAccess(monitor, 'Waiting phone')
    const viewer = await pair(monitor, 'Grandma iPad')
    // The iOS parent's native audio connection is enough to show it online.
    liveKit.listParticipants.mockResolvedValueOnce([{ identity: `${owner.deviceId}:audio` }, { identity: `${monitor.deviceId}:video` }])
    const response = await family(new Request('https://riselight.test/family-devices', { headers: auth(monitor) }), context())
    const body = await response.json() as { devices: { id: string; online: boolean }[]; pending: { displayName: string }[] }
    expect(body.devices).toEqual([
      expect.objectContaining({ id: owner.deviceId, online: true }),
      expect.objectContaining({ id: viewer.deviceId, online: false })
    ])
    expect(body.pending.map(item => item.displayName)).toEqual(['Waiting phone'])
  })
})
