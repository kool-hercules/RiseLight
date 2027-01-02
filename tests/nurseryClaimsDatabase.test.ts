// A nursery device joining an existing family (0004_nursery_claim.sql and
// nursery-claims.ts), against a real Postgres. Runs only when
// MONITOR_TEST_DATABASE_URL points at a disposable database (CI provides one).
import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const deleteRoom = vi.hoisted(() => vi.fn(async (_room: string) => undefined))
vi.mock('livekit-server-sdk', async original => ({
  ...await original<typeof import('livekit-server-sdk')>(),
  RoomServiceClient: class {
    deleteRoom = deleteRoom
    listParticipants = async () => []
  }
}))

import { useQueryForTests } from '../netlify/functions/_lib/db'
import { credentialHash } from '../netlify/functions/_lib/server'
import type { MemberRole } from '../netlify/functions/_lib/permissions'
import bootstrap from '../netlify/functions/monitor-bootstrap'
import claims from '../netlify/functions/nursery-claims'
import family from '../netlify/functions/family-devices'
import mediaToken from '../netlify/functions/media-token'
import nurseries from '../netlify/functions/nurseries'
import redeemInvite from '../netlify/functions/pairing-redeem'
import { migrate } from '../scripts/lib/migrations.mjs'
import { runChecks } from '../scripts/lib/family-access-checks.mjs'
import { CLAIM_HAS_NURSERIES, CLAIM_HAS_PHONES, CLAIM_HAS_PHONES_THERE, type DeviceCredential, type NurseryClaimState, type NurseryList } from '../types/monitor'
import { randomSecret } from '../utils/monitorSecurity'
import { transactionsOn } from './helpers/transactionsOn'

const url = process.env.MONITOR_TEST_DATABASE_URL
// Postgres on a busy CI machine: a test can take longer than the usual 5 seconds.
vi.setConfig({ testTimeout: 20_000 })
const schema = `claims_test_${randomUUID().replace(/-/g, '')}`
let pool: pg.Pool
let address = 0

type Device = Pick<DeviceCredential, 'deviceId' | 'secret'>
type Handler = typeof claims
type Body = Record<string, any>

const one = async (sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows[0]
const call = async (handler: Handler, path: string, device: Device | null, body?: unknown, method = body === undefined ? 'GET' : 'POST') => {
  // A new address each time, so rate limits only apply where a test wants them.
  const response = await handler(new Request(`https://riselight.test${path}`, {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(device ? { authorization: `Device ${device.deviceId}.${device.secret}` } : {})
    }
  }), { ip: `10.1.${address >> 8}.${address++ & 255}` } as never)
  return { status: response.status, body: await response.json() as Body }
}

const newNursery = async (): Promise<DeviceCredential> =>
  (await call(bootstrap, '/monitor-bootstrap', null, { displayName: 'Nursery' })).body.credential
const rename = (monitorId: string, name: string) => pool.query('update monitors set display_name = $2 where id = $1', [monitorId, name])
const addPhone = async (home: DeviceCredential, role: MemberRole, scope: string[] = []): Promise<Device & { memberId: string }> => {
  const { id: memberId } = await one(
    'insert into members (household_id, display_name, access_role) values ($1, $2, $3) returning id', [home.householdId, role, role])
  for (const room of scope) await pool.query('insert into member_nurseries (member_id, monitor_id) values ($1, $2)', [memberId, room])
  const secret = randomSecret()
  const { id: deviceId } = await one(
    `insert into devices (household_id, monitor_id, member_id, display_name, kind, credential_hash)
     values ($1, $2, $3, 'Evan''s iPhone', 'member', $4) returning id`,
    [home.householdId, scope[0] ?? home.monitorId, memberId, credentialHash(secret)])
  return { deviceId, secret, memberId }
}
/** A family with one nursery called Maya and an owner's phone. */
const newFamily = async () => {
  const camera = await newNursery()
  await rename(camera.monitorId, 'Maya')
  return { camera, owner: await addPhone(camera, 'owner') }
}
const makeCode = async (nursery: Device): Promise<string> => (await call(claims, '/nursery-claims', nursery, {})).body.claim
const ask = async (nursery: Device, phone: Device, as: Body) =>
  call(claims, '/nursery-claims/redeem', phone, { claim: await makeCode(nursery), ...as })
const decide = (device: Device, id: string, action = 'approve') => call(claims, `/nursery-claims/${id}`, device, { action })
/** The whole way in: scan, approve on the nursery, confirm on the phone. */
const add = async (nursery: Device, phone: Device, as: Body) => {
  const { requestId } = (await ask(nursery, phone, as)).body
  const approved = await decide(nursery, requestId)
  return approved.status === 200 ? decide(phone, requestId) : approved
}
const roomOf = async (monitorId: string): Promise<string> => (await one('select room_name from monitors where id = $1', [monitorId])).room_name
const token = (device: Device, nurseryId?: string) => call(mediaToken, '/media-token', device, { nurseryId })
const list = async (device: Device) => (await call(nurseries, '/nurseries', device)).body as NurseryList
const names = async (device: Device) => (await list(device)).nurseries.map(room => room.displayName)

describe.skipIf(!url)('adding a nursery on Postgres', () => {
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
    useQueryForTests(async (text, params) => (await pool.query(text, params)).rows, transactionsOn(pool))
  })
  afterAll(async () => {
    const { failures } = await runChecks(pool)
    useQueryForTests(null)
    await pool?.query(`drop schema ${schema} cascade`)
    await pool?.end()
    expect(failures).toEqual([])
  })
  beforeEach(() => deleteRoom.mockClear())

  it('adds the nursery to the family, with the iPad keeping its credential', async () => {
    const { camera, owner } = await newFamily()
    const ipad = await newNursery()
    const asked = await ask(ipad, owner, { displayName: "Leo's room" })
    expect(asked.status).toBe(202)

    const { pending } = (await call(claims, '/nursery-claims', ipad)).body as NurseryClaimState
    expect(pending).toEqual({
      id: asked.body.requestId, nurseryName: "Leo's room", fingerprint: asked.body.fingerprint, replaces: false,
      familyName: 'Our family', requestedBy: "Evan's iPhone", approvedHere: false
    })
    expect((await call(claims, `/nursery-claims/${asked.body.requestId}`, owner)).body).toEqual({ status: 'pending' })

    expect((await decide(ipad, asked.body.requestId)).body).toEqual({ status: 'confirm' })
    expect((await call(claims, '/nursery-claims', ipad)).body).toMatchObject({ householdId: ipad.householdId, pending: { approvedHere: true } })
    expect((await call(claims, `/nursery-claims/${asked.body.requestId}`, owner)).body).toEqual({ status: 'confirm' })

    expect((await decide(owner, asked.body.requestId)).body).toEqual({
      status: 'approved', nursery: { id: ipad.monitorId, displayName: "Leo's room" }, disconnected: true
    })
    expect((await call(claims, `/nursery-claims/${asked.body.requestId}`, owner)).body).toEqual({ status: 'approved' })
    // The iPad learns it from its next look.
    expect((await call(claims, '/nursery-claims', ipad)).body).toMatchObject({
      householdId: camera.householdId, nursery: { id: ipad.monitorId }, pending: null
    })
    expect(await names(owner)).toEqual(['Maya', "Leo's room"])
    const [published, watched] = [await token(ipad), await token(owner, ipad.monitorId)]
    expect(published.body.roomName).toBe(watched.body.roomName)
    expect((await token(owner)).body.nursery.displayName).toBe('Maya')
  })

  it('leaves the family alone until the phone confirms, however often the nursery approves', async () => {
    const { camera, owner } = await newFamily()
    const stranger = await newNursery()
    const { requestId } = (await ask(stranger, owner, { displayName: 'Leo' })).body
    const before = await roomOf(stranger.monitorId)
    for (let index = 0; index < 3; index++) expect((await decide(stranger, requestId)).body).toEqual({ status: 'confirm' })

    expect(await names(owner)).toEqual(['Maya'])
    expect(await one('select household_id from devices where id = $1', [stranger.deviceId])).toEqual({ household_id: stranger.householdId })
    expect(await roomOf(stranger.monitorId)).toBe(before)
    // None of what a nursery device may do in a family.
    expect((await token(stranger, camera.monitorId)).status).toBe(404)
    expect((await call(family, `/family-devices/${owner.deviceId}`, stranger, undefined, 'DELETE')).status).not.toBe(200)
    expect((await token(owner)).status).toBe(200)

    expect((await decide(owner, requestId, 'reject')).body).toEqual({ status: 'rejected' })
    expect((await decide(stranger, requestId)).status).toBe(404)
    expect((await decide(owner, requestId)).status).toBe(404)
    expect(await names(owner)).toEqual(['Maya'])
  })

  it('takes the confirmation only from the phone that scanned, after the nursery, while it may still add one', async () => {
    const { camera, owner } = await newFamily()
    const [admin, caregiver] = [await addPhone(camera, 'admin'), await addPhone(camera, 'caregiver')]
    const ipad = await newNursery()
    const { requestId } = (await ask(ipad, admin, { displayName: 'Leo' })).body
    expect(await decide(admin, requestId)).toEqual({ status: 409, body: { error: 'Approve it on the nursery device first' } })
    expect((await decide(ipad, requestId)).status).toBe(200)
    for (const other of [owner, caregiver]) expect((await decide(other, requestId)).status).toBe(403)
    expect((await decide(camera, requestId)).status).toBe(404)
    await pool.query("update members set access_role = 'caregiver' where id = $1", [admin.memberId])
    expect((await decide(admin, requestId)).status).toBe(410)
    expect(await names(owner)).toEqual(['Maya'])
    await pool.query("update members set access_role = 'admin' where id = $1", [admin.memberId])
    expect((await decide(admin, requestId)).status).toBe(200)
  })

  it('lets in only the device that approved, not one that took its place since', async () => {
    const { owner } = await newFamily()
    const ipad = await newNursery()
    const { requestId } = (await ask(ipad, owner, { displayName: 'Leo' })).body
    expect((await decide(ipad, requestId)).body).toEqual({ status: 'confirm' })
    await pool.query('update devices set revoked_at = now() where id = $1', [ipad.deviceId])
    const secret = randomSecret()
    const { id: deviceId } = await one(
      `insert into devices (household_id, monitor_id, display_name, kind, credential_hash)
       values ($1, $2, 'Other iPad', 'nursery', $3) returning id`, [ipad.householdId, ipad.monitorId, credentialHash(secret)])
    const other = { deviceId, secret }

    expect(await decide(owner, requestId)).toEqual({ status: 409, body: { error: 'Approve it on the nursery device first' } })
    expect(await names(owner)).toEqual(['Maya'])
    expect((await call(claims, `/nursery-claims/${requestId}`, owner)).body).toEqual({ status: 'pending' })
    expect((await call(claims, '/nursery-claims', other)).body.pending).toMatchObject({ approvedHere: false })
    // Its own approval counts, as for any device.
    expect((await decide(other, requestId)).status).toBe(200)
    expect((await decide(owner, requestId)).status).toBe(200)
    expect((await token(ipad)).status).toBe(401)
  })

  it('lets only the phone that scanned pick its request up again, and only while it is waiting', async () => {
    const { camera, owner } = await newFamily()
    const admin = await addPhone(camera, 'admin')
    const ipad = await newNursery()
    const unfinished = async (phone: Device) => (await call(claims, '/nursery-claims', phone)).body
    expect(await unfinished(admin)).toEqual({ request: null })
    const { requestId, fingerprint } = (await ask(ipad, admin, { displayName: 'Leo' })).body
    expect(await unfinished(admin)).toEqual({
      request: { id: requestId, nurseryName: 'Leo', fingerprint, replaces: false, status: 'pending' }
    })
    expect(await unfinished(owner)).toEqual({ request: null })
    await decide(ipad, requestId)
    expect((await unfinished(admin)).request.status).toBe('confirm')
    await pool.query("update pairing_requests set expires_at = now() - interval '1 second' where id = $1", [requestId])
    expect(await unfinished(admin)).toEqual({ request: null })
    await pool.query("update pairing_requests set expires_at = now() + interval '1 minute' where id = $1", [requestId])
    expect((await decide(admin, requestId)).status).toBe(200)
    expect(await unfinished(admin)).toEqual({ request: null })
  })

  it('checks for phones again on the confirmation', async () => {
    const { owner } = await newFamily()
    const ipad = await newNursery()
    const { requestId } = (await ask(ipad, owner, { displayName: 'Leo' })).body
    await decide(ipad, requestId)
    const phone = await addPhone(ipad, 'owner')
    expect(await decide(owner, requestId)).toEqual({ status: 409, body: { error: CLAIM_HAS_PHONES_THERE } })
    expect(CLAIM_HAS_PHONES_THERE).toContain('On that device')
    // Doing what it says works, with the same request.
    await call(family, `/family-devices/${phone.deviceId}`, ipad, undefined, 'DELETE')
    expect((await decide(owner, requestId)).status).toBe(200)
  })

  it('gives the joining nursery a new room, so a phone removed from its old family can\'t use a leftover token', async () => {
    const { owner } = await newFamily()
    const ipad = await newNursery()
    const removed = await addPhone(ipad, 'owner')
    // Taken by the phone itself, and by anything after the removal rotated it.
    const first = (await token(removed)).body.roomName
    expect((await call(family, `/family-devices/${removed.deviceId}`, ipad, undefined, 'DELETE')).status).toBe(200)
    const last = (await token(ipad)).body.roomName
    deleteRoom.mockClear()

    expect((await add(ipad, owner, { displayName: 'Leo' })).status).toBe(200)
    const now = await roomOf(ipad.monitorId)
    expect([first, last]).not.toContain(now)
    expect(deleteRoom.mock.calls).toEqual([[last]])
    expect((await token(removed)).status).toBe(401)
  })

  it('shows the new nursery to members of every nursery, and not to members limited to some', async () => {
    const { camera, owner } = await newFamily()
    const everywhere = await addPhone(camera, 'caregiver')
    const limited = await addPhone(camera, 'sitter', [camera.monitorId])
    const ipad = await newNursery()
    await add(ipad, owner, { displayName: 'Leo' })
    expect(await names(everywhere)).toEqual(['Maya', 'Leo'])
    expect(await names(limited)).toEqual(['Maya'])
    expect((await token(limited, ipad.monitorId)).status).toBe(404)
  })

  it('replaces a nursery\'s device: same nursery, same viewers, old device out', async () => {
    const { camera, owner } = await newFamily()
    const limited = await addPhone(camera, 'sitter', [camera.monitorId])
    const [ipad, oldRoom] = [await newNursery(), await roomOf(camera.monitorId)]
    const temporary = await roomOf(ipad.monitorId)
    const approved = await add(ipad, owner, { replaceNurseryId: camera.monitorId })
    expect(approved.body).toMatchObject({ status: 'approved', nursery: { id: camera.monitorId, displayName: 'Maya' } })
    expect(await names(owner)).toEqual(['Maya'])
    expect(await names(limited)).toEqual(['Maya'])
    expect((await token(camera)).status).toBe(401)
    expect((await token(ipad)).body.roomName).toBe((await token(limited)).body.roomName)
    expect(await roomOf(camera.monitorId)).not.toBe(oldRoom)
    expect(deleteRoom.mock.calls.flat().sort()).toEqual([oldRoom, temporary].sort())
  })

  it('refuses a nursery with phones paired, before the code and on approval, and works once they are removed', async () => {
    const { owner } = await newFamily()
    const ipad = await newNursery()
    const asked = await ask(ipad, owner, { displayName: 'Leo' })
    const phone = await addPhone(ipad, 'owner')
    expect(await decide(ipad, asked.body.requestId)).toEqual({ status: 409, body: { error: CLAIM_HAS_PHONES } })
    expect(await call(claims, '/nursery-claims', ipad, {})).toEqual({ status: 409, body: { error: CLAIM_HAS_PHONES } })
    expect((await token(phone)).status).toBe(200)
    await call(family, `/family-devices/${phone.deviceId}`, ipad, undefined, 'DELETE')
    expect((await add(ipad, owner, { displayName: 'Leo' })).status).toBe(200)
  })

  it('refuses to move a nursery out of a family that has others', async () => {
    const { owner } = await newFamily()
    const ipad = await newNursery()
    await add(ipad, owner, { displayName: 'Leo' })
    expect(await call(claims, '/nursery-claims', ipad, {})).toEqual({ status: 409, body: { error: CLAIM_HAS_NURSERIES } })
  })

  it('only lets an owner or admin ask', async () => {
    const { camera, owner } = await newFamily()
    const ipad = await newNursery()
    for (const role of ['caregiver', 'sitter'] as const) {
      expect((await ask(ipad, await addPhone(camera, role), { displayName: 'Leo' })).status).toBe(403)
    }
    const admin = await addPhone(camera, 'admin')
    const asked = await ask(ipad, admin, { displayName: 'Leo' })
    expect(asked.status).toBe(202)
    expect((await decide(admin, asked.body.requestId)).status).toBe(409)
    expect((await decide(camera, asked.body.requestId)).status).toBe(404)
    expect((await call(claims, `/nursery-claims/${asked.body.requestId}`, owner)).status).toBe(404)
    expect((await call(claims, '/nursery-claims', owner, {})).status).toBe(403)
    // Someone who has lost the right since asking can't have it approved.
    await pool.query("update members set access_role = 'caregiver' where id = $1", [admin.memberId])
    expect((await decide(ipad, asked.body.requestId)).status).toBe(410)
  })

  it('keeps names unique, without using up the code', async () => {
    const { owner } = await newFamily()
    const ipad = await newNursery()
    const claim = await makeCode(ipad)
    const redeem = (displayName: string) => call(claims, '/nursery-claims/redeem', owner, { claim, displayName })
    expect((await redeem('maya')).status).toBe(409)
    expect((await redeem('Leo')).status).toBe(202)
    expect((await redeem('maya')).status).toBe(409)
  })

  it('hands the phone that used a code its own request again, and nobody anything else', async () => {
    const { camera, owner } = await newFamily()
    const admin = await addPhone(camera, 'admin')
    const [ipad, other] = [await newNursery(), await newNursery()]
    // An older one, from another iPad, for the same room.
    await ask(other, owner, { replaceNurseryId: camera.monitorId })
    const claim = await makeCode(ipad)
    const redeem = (phone: Device, as: Body) => call(claims, '/nursery-claims/redeem', phone, { claim, ...as })
    await pool.query("update pairing_invites set expires_at = now() where invite_hash = $1", [credentialHash(claim)])
    expect((await redeem(owner, { replaceNurseryId: camera.monitorId })).status).toBe(410)
    await pool.query("update pairing_invites set expires_at = now() + interval '1 minute' where invite_hash = $1", [credentialHash(claim)])

    const first = await redeem(owner, { displayName: 'Leo' })
    const again = await redeem(owner, { replaceNurseryId: camera.monitorId })
    expect(again).toEqual({ status: 202, body: { ...first.body, nurseryName: 'Leo', replaces: false } })
    expect((await redeem(admin, { displayName: 'Leo' })).status).toBe(410)
    await decide(owner, first.body.requestId, 'reject')
    expect((await redeem(owner, { displayName: 'Leo' })).status).toBe(410)
  })

  it('refuses to replace another family\'s nursery', async () => {
    const [{ owner }, theirs] = [await newFamily(), await newFamily()]
    const ipad = await newNursery()
    expect((await ask(ipad, owner, { replaceNurseryId: theirs.camera.monitorId })).status).toBe(404)
  })

  it('lets only one of several nurseries take a name asked for at the same time', async () => {
    const { owner } = await newFamily()
    const results = []
    const waiting: string[] = []
    for (let index = 0; index < 3; index++) {
      const ipad = await newNursery()
      const { requestId } = (await ask(ipad, owner, { displayName: 'Leo' })).body
      await decide(ipad, requestId)
      waiting.push(requestId)
    }
    results.push(...await Promise.all(waiting.map(id => decide(owner, id))))
    expect(results.map(result => result.status).sort()).toEqual([200, 409, 409])
  })

  it('can be turned down, and a new code drops the last request', async () => {
    const { owner } = await newFamily()
    const ipad = await newNursery()
    const first = (await ask(ipad, owner, { displayName: 'Leo' })).body.requestId
    expect((await decide(ipad, first, 'reject')).body).toEqual({ status: 'rejected' })
    const second = (await ask(ipad, owner, { displayName: 'Leo' })).body.requestId
    await makeCode(ipad)
    expect((await call(claims, `/nursery-claims/${second}`, owner)).body).toEqual({ status: 'rejected' })
    expect((await decide(ipad, second)).status).toBe(404)
    expect(await names(owner)).toEqual(['Maya'])
  })

  it('expires, both the code and the request', async () => {
    const { owner } = await newFamily()
    const ipad = await newNursery()
    const claim = await makeCode(ipad)
    await pool.query("update pairing_invites set expires_at = now() - interval '1 second' where household_id = $1", [ipad.householdId])
    expect((await call(claims, '/nursery-claims/redeem', owner, { claim, displayName: 'Leo' })).status).toBe(410)
    const { requestId } = (await ask(ipad, owner, { displayName: 'Leo' })).body
    await pool.query("update pairing_requests set expires_at = now() - interval '1 second' where id = $1", [requestId])
    expect((await call(claims, `/nursery-claims/${requestId}`, owner)).body).toEqual({ status: 'expired' })
    expect((await decide(ipad, requestId)).status).toBe(404)
  })

  it('never lets a claim code pair a phone, or shows a claim as a phone waiting to join', async () => {
    const { owner } = await newFamily()
    const ipad = await newNursery()
    const claim = await makeCode(ipad)
    const paired = await call(redeemInvite, '/pairing-invites/redeem', null, { invite: claim, deviceName: 'Phone', deviceSecret: randomSecret() })
    expect(paired.status).toBe(410)
    const { requestId } = (await call(claims, '/nursery-claims/redeem', owner, { claim, displayName: 'Leo' })).body
    expect(requestId).toBeTruthy()
    expect((await call(family, '/family-devices', ipad)).body.pending).toEqual([])
    await expect(pool.query("select decide_join_request($1, $2, 'approve')", [requestId, ipad.deviceId])).rejects.toThrow('unsupported pairing purpose')
  })

  it('gives up quickly, changing nothing, when something holds the table', async () => {
    const blocked = `${schema}_blocked`
    const [client, holder] = [new pg.Client({ connectionString: url }), new pg.Client({ connectionString: url })]
    await Promise.all([client.connect(), holder.connect()])
    try {
      await client.query(`create schema ${blocked}`)
      for (const each of [client, holder]) await each.query(`set search_path to ${blocked}`)
      await migrate(client, { through: '0003_family_access_fixes.sql' })
      await holder.query('begin')
      await holder.query('select 1 from pairing_requests')
      const started = Date.now()
      await expect(migrate(client)).rejects.toThrow('lock timeout')
      expect(Date.now() - started).toBeLessThan(6000)
      await holder.query('commit')
      // Nothing was left behind, so running it again works, and the limit
      // didn't outlive the migration.
      expect(await migrate(client, { through: '0004_nursery_claim.sql' })).toEqual(['0004_nursery_claim.sql'])
      expect((await client.query('show lock_timeout')).rows).toEqual([{ lock_timeout: '0' }])
    } finally {
      await holder.end()
      await client.query(`drop schema if exists ${blocked} cascade`)
      await client.end()
    }
  }, 15_000)

  it('applies over claim rows that predate it, and never approves one', async () => {
    const old = `${schema}_old`
    const client = new pg.Client({ connectionString: url })
    await client.connect()
    try {
      await client.query(`create schema ${old}`)
      await client.query(`set search_path to ${old}`)
      await migrate(client, { through: '0003_family_access_fixes.sql' })
      const { rows: [row] } = await client.query(`
        with h as (insert into households default values returning id),
             m as (insert into monitors (household_id, room_name) select id, 'old-room' from h returning id, household_id),
             d as (insert into devices (household_id, monitor_id, display_name, kind, role, credential_hash)
                   select household_id, id, 'iPad', 'nursery', 'monitor', 'hash' from m returning id, household_id, monitor_id),
             i as (insert into pairing_invites (household_id, monitor_id, created_by_device_id, invite_hash, expires_at, purpose)
                   select household_id, monitor_id, id, 'invite', now() + interval '1 hour', 'nursery_claim' from d returning id, household_id, monitor_id)
        insert into pairing_requests (invite_id, household_id, monitor_id, display_name, requested_credential_hash, fingerprint, purpose, device_kind)
        select i.id, i.household_id, i.monitor_id, 'Old', 'x', '1', 'nursery_claim', 'nursery' from i
        returning id, (select id from d) as device_id`)
      expect(await migrate(client)).toContain('0004_nursery_claim.sql')
      await expect(client.query("select claim_nursery($1, $2, 'approve')", [row.id, row.device_id])).rejects.toThrow('claimant no longer has access')
    } finally {
      await client.query(`drop schema if exists ${old} cascade`)
      await client.end()
    }
  })
})
