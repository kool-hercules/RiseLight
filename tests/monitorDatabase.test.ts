// End-to-end tests of the monitor API against a real Postgres: the migration,
// the plpgsql functions and every handler's SQL. Runs only when
// MONITOR_TEST_DATABASE_URL points at a disposable database (CI provides one).
// Requests use the same /route/:id URLs the app sends, as Netlify delivers them.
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
import { migrate } from '../scripts/lib/migrations.mjs'
import { credentialHash } from '../netlify/functions/_lib/server'

const url = process.env.MONITOR_TEST_DATABASE_URL
// Postgres on a busy CI machine: a test can take longer than the usual 5 seconds.
vi.setConfig({ testTimeout: 20_000 })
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

const decide = (approver: DeviceCredential, requestId: string, action: 'approve' | 'reject', code?: string) =>
  requests(post(`/pairing-requests/${requestId}`, { action, code }, auth(approver)), context())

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
    await migrate(admin)
    await admin.end()
    pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}`, max: 8 })
    useQueryForTests(async (text, params) => (await pool.query(text, params)).rows, async statements => {
      const client = await pool.connect()
      try {
        await client.query('begin')
        const results = []
        for (const [text, params] of statements) results.push((await client.query(text, params)).rows)
        await client.query('commit')
        return results
      } catch (error) {
        await client.query('rollback')
        throw error
      } finally {
        client.release()
      }
    })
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

  it('has no family device cap, even under concurrent approvals', async () => {
    const monitor = await newMonitor()
    await pair(monitor, 'Parent iPhone')
    // One live pairing code at a time, so the requests are made one by one.
    const waiting = []
    for (const name of ['Second', 'Third', 'Fourth', 'Fifth']) waiting.push(await requestAccess(monitor, `${name} phone`))
    const results = await Promise.all(waiting.map(item => decide(monitor, item.requestId, 'approve')))
    expect(results.map(response => response.status)).toEqual([200, 200, 200, 200])
    const { rows } = await pool.query(
      `select access_role::text as role, count(*)::int as count from members
        where household_id = $1 and removed_at is null group by 1 order by 1`,
      [monitor.householdId]
    )
    expect(rows).toEqual([{ role: 'caregiver', count: 4 }, { role: 'owner', count: 1 }])
  })

  it('does not let a viewer (caregiver) create invitations', async () => {
    const monitor = await newMonitor()
    await pair(monitor, 'Parent iPhone')
    const viewer = await pair(monitor, 'Grandma iPad')
    expect((await invites(post('/pairing-invites', {}, auth(viewer)), context())).status).toBe(403)
  })

  it('records the client version header, and requests without it as legacy', async () => {
    const monitor = await newMonitor()
    const owner = await pair(monitor, 'Parent iPhone')
    await mediaToken(post('/media-token', { purpose: 'audio' }, auth(owner)), context())
    let { rows } = await pool.query('select client_version, legacy_client_seen_at from devices where id = $1', [owner.deviceId])
    expect(rows[0].client_version).toBeNull()
    expect(rows[0].legacy_client_seen_at).not.toBeNull()

    await mediaToken(post('/media-token', {}, { ...auth(owner), 'x-riselight-client': 'riselight-web; api=1' }), context())
    ;({ rows } = await pool.query('select client_version, client_version_seen_at from devices where id = $1', [owner.deviceId]))
    expect(rows[0]).toEqual(expect.objectContaining({ client_version: 'riselight-web; api=1' }))
    expect(rows[0].client_version_seen_at).not.toBeNull()
  })

  it('refuses a device whose member was removed, whose access expired or whose family was deleted', async () => {
    const monitor = await newMonitor()
    const owner = await pair(monitor, 'Parent iPhone')
    const viewer = await pair(monitor, 'Sitter phone')
    expect((await token(viewer)).status).toBe(200)

    await pool.query(`update members set access_role = 'sitter', access_expires_at = now() - interval '1 second'
                       where id = (select member_id from devices where id = $1)`, [viewer.deviceId])
    expect((await token(viewer)).status).toBe(401)

    await pool.query('update households set deleted_at = now() where id = $1', [monitor.householdId])
    expect((await token(owner)).status).toBe(401)
    expect((await token(monitor)).status).toBe(401)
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

  // F1 has no handler that creates a request to add a phone to an existing
  // member, so these tests insert one the way F3's flow will.
  const requestOwnDevice = async (monitor: DeviceCredential, member: DeviceCredential, createdByMember = true) => {
    const memberId = (await pool.query('select member_id from devices where id = $1', [member.deviceId])).rows[0].member_id as string
    const invite = (await pool.query(
      `insert into pairing_invites (household_id, created_by_device_id, created_by_member_id, invite_hash, expires_at, consumed_at, purpose, target_member_id)
       values ($1, $2, $3, $4, now() + interval '5 minutes', now(), 'device', $5) returning id`,
      [monitor.householdId, member.deviceId, createdByMember ? memberId : null, randomUUID(), memberId])).rows[0].id as string
    const deviceSecret = randomSecret()
    const requestId = (await pool.query(
      `insert into pairing_requests (invite_id, household_id, monitor_id, display_name, requested_credential_hash, fingerprint, purpose, expires_at)
       values ($1, $2, $3, 'Second phone', $4, '123 456', 'device', now() + interval '30 minutes') returning id`,
      [invite, monitor.householdId, monitor.monitorId, credentialHash(deviceSecret)])).rows[0].id as string
    return { requestId, deviceSecret, memberId }
  }

  it('lets a caregiver approve a request to add their own phone, but not anyone else\'s', async () => {
    const monitor = await newMonitor()
    await pair(monitor, 'Parent iPhone')
    const caregiver = await pair(monitor, 'Grandma iPad')
    const other = await pair(monitor, 'Grandpa iPad')

    const theirs = await requestOwnDevice(monitor, other)
    expect((await decide(caregiver, theirs.requestId, 'approve')).status).toBe(403)

    const mine = await requestOwnDevice(monitor, caregiver)
    expect((await decide(caregiver, mine.requestId, 'approve', '123456')).status).toBe(200)
    const second = await collect(mine.requestId, mine.deviceSecret)
    expect(second.role).toBe('viewer')
    const owner = (await pool.query('select member_id from devices where id = $1', [second.deviceId])).rows[0].member_id
    expect(owner).toBe(mine.memberId)
  })

  it('maps a request whose member is gone to not found', async () => {
    const monitor = await newMonitor()
    await pair(monitor, 'Parent iPhone')
    const caregiver = await pair(monitor, 'Grandma iPad')
    const pending = await requestOwnDevice(monitor, caregiver, false)
    await pool.query('update members set removed_at = now() where id = $1', [pending.memberId])
    const response = await decide(monitor, pending.requestId, 'approve', '123456')
    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: 'That family member no longer has access' })
  })

  it('does not hand a credential to a sitter whose window has ended', async () => {
    const monitor = await newMonitor()
    await pair(monitor, 'Parent iPhone')
    const { requestId, deviceSecret } = await requestAccess(monitor, 'Sitter phone')
    expect((await decide(monitor, requestId, 'approve')).status).toBe(200)
    await pool.query(`update members set access_role = 'sitter', access_expires_at = now() - interval '1 second'
                       where id = (select created_member_id from pairing_requests where id = $1)`, [requestId])
    const response = await requests(new Request(`https://riselight.test/pairing-requests/${requestId}`, {
      headers: { 'x-pairing-device-secret': deviceSecret }
    }), context())
    expect(await response.json()).toEqual({ status: 'rejected' })
  })

  it('tells the device list which devices it may revoke, so an admin never sees the owner as revocable', async () => {
    const monitor = await newMonitor()
    const owner = await pair(monitor, 'Parent iPhone')
    const admin = await pair(monitor, 'Admin phone')
    const otherAdmin = await pair(monitor, 'Other admin phone')
    const caregiver = await pair(monitor, 'Grandma iPad')
    await pool.query(`update members set access_role = 'admin'
                       where id in (select member_id from devices where id = any($1))`, [[admin.deviceId, otherAdmin.deviceId]])

    const list = async (actor: DeviceCredential) => {
      const response = await family(new Request('https://riselight.test/family-devices', { headers: auth(actor) }), context())
      const body = await response.json() as { devices: { id: string; role: string; canRevoke: boolean }[] }
      return Object.fromEntries(body.devices.map(device => [device.id, device.canRevoke]))
    }
    expect(await list(admin)).toEqual({
      [owner.deviceId]: false,
      [admin.deviceId]: false,
      [otherAdmin.deviceId]: false,
      [caregiver.deviceId]: true
    })
    expect(await list(owner)).toEqual({
      [owner.deviceId]: false,
      [admin.deviceId]: true,
      [otherAdmin.deviceId]: true,
      [caregiver.deviceId]: true
    })
    expect(Object.values(await list(monitor))).toEqual([true, true, true, true])
    // The server agrees with what the list says.
    expect((await revoke(admin, owner.deviceId)).status).toBe(403)
    expect((await revoke(admin, otherAdmin.deviceId)).status).toBe(403)
    expect((await revoke(admin, caregiver.deviceId)).status).toBe(200)
  })

  it('treats an invitation for a deleted family or a removed nursery as expired', async () => {
    const redeemWith = async (invite: string) =>
      redeem(post('/pairing-invites/redeem', { invite, deviceName: 'Phone', deviceSecret: randomSecret() }), context())
    const newInvite = async (monitor: DeviceCredential) =>
      (await (await invites(post('/pairing-invites', {}, auth(monitor)), context())).json() as { invite: string }).invite

    const deleted = await newMonitor()
    const deletedInvite = await newInvite(deleted)
    await pool.query('update households set deleted_at = now() where id = $1', [deleted.householdId])
    expect((await redeemWith(deletedInvite)).status).toBe(410)

    const removed = await newMonitor()
    const removedInvite = await newInvite(removed)
    await pool.query('update monitors set removed_at = now() where id = $1', [removed.monitorId])
    expect((await redeemWith(removedInvite)).status).toBe(410)
    expect((await pool.query('select count(*)::int as count from pairing_requests where household_id = any($1)',
      [[deleted.householdId, removed.householdId]])).rows[0].count).toBe(0)
  })

  it('gives a member device whose home nursery was removed no other room', async () => {
    const monitor = await newMonitor()
    const owner = await pair(monitor, 'Parent iPhone')
    expect((await token(owner)).status).toBe(200)
    await pool.query('update monitors set removed_at = now() where id = $1', [monitor.monitorId])
    expect((await token(owner)).status).toBe(410)
  })
})
