// Several nurseries together with remote invites and sitters, against a real
// Postgres: who gets into which room, whose view ends, and that joining a
// family and pairing a phone never lock each other up. Runs only when
// MONITOR_TEST_DATABASE_URL points at a disposable database.
import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const liveKit = vi.hoisted(() => ({
  deleteRoom: vi.fn(async (_room: string): Promise<void> => undefined),
  listRooms: vi.fn(async (): Promise<{ name: string }[]> => []),
  listParticipants: vi.fn(async (_room: string): Promise<{ identity: string; metadata: string }[]> => [])
}))
vi.mock('livekit-server-sdk', async original => ({
  ...await original<typeof import('livekit-server-sdk')>(),
  RoomServiceClient: class {
    deleteRoom = liveKit.deleteRoom
    listRooms = liveKit.listRooms
    listParticipants = liveKit.listParticipants
  }
}))

import { useQueryForTests } from '../netlify/functions/_lib/db'
import { credentialHash } from '../netlify/functions/_lib/server'
import bootstrap from '../netlify/functions/monitor-bootstrap'
import { expireSitters } from '../netlify/functions/expire-sitters'
import devices from '../netlify/functions/family-devices'
import invites from '../netlify/functions/family-invites'
import mediaToken from '../netlify/functions/media-token'
import claims from '../netlify/functions/nursery-claims'
import nurseries from '../netlify/functions/nurseries'
import pairingInvites from '../netlify/functions/pairing-invites'
import redeemInvite from '../netlify/functions/pairing-redeem'
import requests from '../netlify/functions/pairing-requests'
import { migrate } from '../scripts/lib/migrations.mjs'
import { NURSERY_NOT_FOUND, type DeviceCredential, type MemberRole } from '../types/monitor'
import { randomSecret } from '../utils/monitorSecurity'

const url = process.env.MONITOR_TEST_DATABASE_URL
const schema = `several_nurseries_${randomUUID().replace(/-/g, '')}`
let pool: pg.Pool
let address = 0

type Device = Pick<DeviceCredential, 'deviceId' | 'secret'>
type Body = Record<string, any>

const sql = async (text: string, params: unknown[] = []) => (await pool.query(text, params)).rows as Body[]
const call = async (handler: typeof claims, path: string, device: Device | null, body?: unknown, extra: Record<string, string> = {}) => {
  const response = await handler(new Request(`https://riselight.test${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    body: body === undefined ? undefined : JSON.stringify(body),
    headers: {
      'x-riselight-client': 'riselight-web; api=2',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(device ? { authorization: `Device ${device.deviceId}.${device.secret}` } : {}),
      ...extra
    }
  }), { ip: `10.2.${address >> 8}.${address++ & 255}` } as never)
  return { status: response.status, body: await response.json() as Body }
}

const newNursery = async (): Promise<DeviceCredential> =>
  (await call(bootstrap, '/monitor-bootstrap', null, { displayName: 'Nursery' })).body.credential
const addPhone = async (home: DeviceCredential, role: MemberRole): Promise<Device> => {
  const [{ id: memberId }] = await sql(
    'insert into members (household_id, display_name, access_role) values ($1, $2, $3) returning id', [home.householdId, role, role])
  const secret = randomSecret()
  const [{ id }] = await sql(
    `insert into devices (household_id, monitor_id, member_id, display_name, kind, credential_hash)
     values ($1, $2, $3, $4, 'member', $5) returning id`, [home.householdId, home.monitorId, memberId, role, credentialHash(secret)])
  return { deviceId: id, secret }
}
const makeCode = async (ipad: Device): Promise<string> => (await call(claims, '/nursery-claims', ipad, {})).body.claim
const redeemClaim = (phone: Device, claim: string, as: Body) => call(claims, '/nursery-claims/redeem', phone, { claim, ...as })
const decideClaim = (device: Device, id: string) => call(claims, `/nursery-claims/${id}`, device, { action: 'approve' })
/** Scanned and approved on the new device; the phone has yet to confirm. */
const readyToConfirm = async (ipad: Device, phone: Device, as: Body): Promise<string> => {
  const { requestId } = (await redeemClaim(phone, await makeCode(ipad), as)).body
  expect((await decideClaim(ipad, requestId)).status).toBe(200)
  return requestId
}

/** One family, two rooms: Maya and Leo. */
const twoRooms = async () => {
  const maya = await newNursery()
  await sql("update monitors set display_name = 'Maya' where id = $1", [maya.monitorId])
  const owner = await addPhone(maya, 'owner')
  const leo = await newNursery()
  expect((await decideClaim(owner, await readyToConfirm(leo, owner, { displayName: 'Leo' }))).body.status).toBe('approved')
  liveKit.deleteRoom.mockClear()
  return { maya, leo, owner }
}

/** Invited from the owner's phone and let in with the code they read out. */
const invite = async (owner: Device, role: 'sitter' | 'caregiver', nurseryIds?: string[]): Promise<Device> => {
  const created = await call(invites, '/family-invites', owner, {
    kind: 'member', role, nurseryIds, ...(role === 'sitter' ? { accessExpiresAt: new Date(Date.now() + 7_200_000).toISOString() } : {})
  })
  expect(created.status).toBe(201)
  const deviceSecret = randomSecret()
  const token = new URLSearchParams(new URL(created.body.link).hash.slice(1)).get('i')
  const joining = (await call(redeemInvite, '/pairing-invites/redeem', null, { invite: token, deviceName: 'Riley', deviceSecret })).body
  expect((await call(requests, `/pairing-requests/${joining.requestId}`, owner, { action: 'approve', code: joining.fingerprint })).status).toBe(200)
  return (await call(requests, `/pairing-requests/${joining.requestId}`, null, undefined, { 'x-pairing-device-secret': deviceSecret })).body.credential
}

const rooms = new Map<string, Map<string, string>>()
let closingFails = false
const open = (device: Device, nurseryId?: string) => call(mediaToken, '/media-token', device, { nurseryId })
const enter = async (device: Device, nurseryId?: string): Promise<string> => {
  const { status, body } = await open(device, nurseryId)
  expect(status).toBe(200)
  const { metadata } = JSON.parse(Buffer.from(body.token.split('.')[1], 'base64url').toString()) as { metadata: string }
  if (!rooms.has(body.roomName)) rooms.set(body.roomName, new Map())
  rooms.get(body.roomName)!.set(`${device.deviceId}:video`, metadata)
  return body.roomName
}
const leave = (device: Device) => rooms.forEach(people => people.delete(`${device.deviceId}:video`))
const inside = (device: Device) => [...rooms].filter(([, people]) => people.has(`${device.deviceId}:video`)).map(([room]) => room)
const windowEnds = async (sitter: Device) => {
  const ended = '2026-12-01T00:00:00.000Z'
  await sql('update members set access_expires_at = $2 where id = (select member_id from devices where id = $1)', [sitter.deviceId, ended])
  for (const people of rooms.values()) {
    if (people.has(`${sitter.deviceId}:video`)) people.set(`${sitter.deviceId}:video`, JSON.stringify({ role: 'viewer', accessExpiresAt: ended }))
  }
}
const runAt = (minute: number) => expireSitters(new Date(Date.UTC(2026, 11, 22, 20, minute, 10)))

describe.skipIf(!url)('several nurseries on Postgres', () => {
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
    pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}`, max: 12 })
    useQueryForTests(async (text, params) => (await pool.query(text, params)).rows)
  })
  afterAll(async () => {
    useQueryForTests(null)
    await pool?.query(`drop schema ${schema} cascade`)
    await pool?.end()
  })
  beforeEach(async () => {
    await sql('delete from api_rate_limits')
    await sql('update members set removed_at = now() where access_expires_at <= now() and removed_at is null')
    rooms.clear()
    closingFails = false
    liveKit.deleteRoom.mockReset().mockImplementation(async room => {
      if (closingFails) throw new Error('timeout')
      if (!rooms.delete(room)) throw Object.assign(new Error('room not found'), { status: 404 })
    })
    liveKit.listRooms.mockReset().mockImplementation(async () => [...rooms.keys()].map(name => ({ name })))
    liveKit.listParticipants.mockReset().mockImplementation(async room =>
      [...rooms.get(room) ?? []].map(([identity, metadata]) => ({ identity, metadata })))
  })
  afterEach(() => { vi.restoreAllMocks() })

  describe('someone invited to one room', () => {
    it.each(['sitter', 'caregiver'] as const)('cannot open, list or learn of the other (%s)', async role => {
      const { maya, leo, owner } = await twoRooms()
      const limited = await invite(owner, role, [leo.monitorId])
      expect((await open(limited, leo.monitorId)).body.nursery).toEqual({ id: leo.monitorId, displayName: 'Leo' })
      const refused = await open(limited, maya.monitorId)
      expect(refused).toEqual({ status: 404, body: { error: NURSERY_NOT_FOUND } })
      expect(await open(limited, randomUUID())).toEqual(refused)
      expect((await call(nurseries, '/nurseries', limited)).body.nurseries.map((room: Body) => room.displayName)).toEqual(['Leo'])
      // Naming no room gives the one they may watch.
      expect((await open(limited)).body.nursery.id).toBe(leo.monitorId)
      // A capitalized ID is the same nursery, not a way round.
      expect((await open(limited, maya.monitorId.toUpperCase())).status).toBe(404)
    })

    it('has their view ended in a room taken off their list, and nowhere else', async () => {
      const { maya, leo, owner } = await twoRooms()
      const sitter = await invite(owner, 'sitter')
      const [mayasRoom, leosRoom] = [await enter(maya), await enter(leo)]
      await enter(owner, leo.monitorId)
      await enter(sitter, maya.monitorId)
      await sql('insert into member_nurseries (member_id, monitor_id) select member_id, $2 from devices where id = $1', [sitter.deviceId, leo.monitorId])
      expect(await runAt(15)).toEqual({ expired: 0, closed: 1 })
      expect(inside(sitter)).toEqual([])
      expect(inside(owner)).toEqual([leosRoom])
      expect(await enter(maya)).not.toBe(mayasRoom)
      // They still have the other room.
      expect(await enter(sitter, leo.monitorId)).toBe(leosRoom)
      expect(await runAt(30)).toEqual({ expired: 0, closed: 0 })
    })
  })

  describe('a sitter whose time is up', () => {
    it('is put out of the room they switched to, and the other room carries on', async () => {
      const { maya, leo, owner } = await twoRooms()
      const sitter = await invite(owner, 'sitter')
      const [mayasRoom, leosRoom] = [await enter(maya), await enter(leo)]
      // Started in Maya's room, their home one, then switched to Leo's.
      expect(await enter(sitter)).toBe(mayasRoom)
      leave(sitter)
      expect(await enter(sitter, leo.monitorId)).toBe(leosRoom)
      await enter(owner, maya.monitorId)
      await windowEnds(sitter)

      expect(await runAt(5)).toEqual({ expired: 1, closed: 1 })
      expect(liveKit.deleteRoom.mock.calls).toEqual([[leosRoom]])
      expect(inside(sitter)).toEqual([])
      expect(inside(owner)).toEqual([mayasRoom])
      expect(inside(maya)).toEqual([mayasRoom])
      expect((await open(maya)).body.roomName).toBe(mayasRoom)
      // A token LiveKit renewed for the sitter opens only the old, empty room.
      expect(await enter(leo)).not.toBe(leosRoom)
      expect((await open(sitter, leo.monitorId)).status).toBe(401)
      expect((await open(sitter, maya.monitorId)).status).toBe(401)
    })

    it('is put out of both rooms when caught in the middle of switching', async () => {
      const { maya, leo, owner } = await twoRooms()
      const sitter = await invite(owner, 'sitter')
      await enter(maya)
      await enter(leo)
      await enter(sitter, maya.monitorId)
      await enter(sitter, leo.monitorId)
      await windowEnds(sitter)
      expect(await runAt(5)).toEqual({ expired: 1, closed: 2 })
      expect(inside(sitter)).toEqual([])
      expect(await enter(maya)).toBe(await enter(owner, maya.monitorId))
      expect(await enter(leo)).toBe(await enter(owner, leo.monitorId))
    })
  })

  describe('replacing a device', () => {
    it('says so when the old room would not close, and the scheduled run closes it', async () => {
      const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const { maya, leo, owner } = await twoRooms()
      const next = await newNursery()
      const old = await enter(maya)
      const leosRoom = await enter(leo)
      await enter(owner, maya.monitorId)
      const requestId = await readyToConfirm(next, owner, { replaceNurseryId: maya.monitorId })
      closingFails = true
      const confirmed = await decideClaim(owner, requestId)
      expect(confirmed.body).toEqual({ status: 'approved', nursery: { id: maya.monitorId, displayName: 'Maya' }, disconnected: false })
      // Both old rooms, tried twice each, and logged without their names.
      expect(liveKit.deleteRoom).toHaveBeenCalledTimes(4)
      expect(log).toHaveBeenCalled()
      expect(log.mock.calls.flat().join(' ')).not.toContain(old)
      // The parent is still being shown the device that was replaced.
      expect(inside(owner)).toEqual(inside(maya))

      closingFails = false
      expect(await runAt(15)).toEqual({ expired: 0, closed: 1 })
      expect(inside(maya)).toEqual([])
      expect(inside(leo)).toEqual([leosRoom])
      expect((await open(maya)).status).toBe(401)
      expect(await enter(owner, maya.monitorId)).toBe(await enter(next))
    })

    it('closes on the second try without a warning', async () => {
      const { maya, owner } = await twoRooms()
      const next = await newNursery()
      await enter(maya)
      const requestId = await readyToConfirm(next, owner, { replaceNurseryId: maya.monitorId })
      liveKit.deleteRoom.mockRejectedValueOnce(new Error('timeout'))
      expect((await decideClaim(owner, requestId)).body.disconnected).toBe(true)
      expect(inside(maya)).toEqual([])
    })
  })

  describe('locks', () => {
    // Holds the iPad's family as claim_nursery does, starts `work`, then goes on
    // to the invitations as claim_nursery does. Whoever took an invitation
    // before the family would now be waiting for us, and we for them.
    const whileMoving = async <T>(ipad: DeviceCredential, work: () => Promise<T>): Promise<T> => {
      const other = await pool.connect()
      try {
        await other.query('begin')
        const { rows: [{ pid }] } = await other.query('select pg_backend_pid() as pid')
        await other.query('select 1 from households where id = $1 for update', [ipad.householdId])
        const waiting = work()
        await vi.waitFor(async () => expect((await sql(
          'select 1 from pg_stat_activity where $1::int = any(pg_blocking_pids(pid))', [pid])).length).toBeGreaterThan(0), { timeout: 3000 })
        await other.query('update pairing_invites set revoked_at = revoked_at where household_id = $1', [ipad.householdId])
        await other.query('commit')
        return await waiting
      } finally {
        await other.query('rollback').catch(() => undefined)
        other.release()
      }
    }

    it('takes the family before the invitation, in every step that uses one', async () => {
      const { owner } = await twoRooms()
      const ipad = await newNursery()
      const claim = await makeCode(ipad)
      expect((await whileMoving(ipad, () => redeemClaim(owner, claim, { displayName: 'Third' }))).status).toBe(202)
      expect((await whileMoving(ipad, () => call(claims, '/nursery-claims', ipad, {}))).status).toBe(201)
      expect((await whileMoving(ipad, () => call(pairingInvites, '/pairing-invites', ipad, {}))).status).toBe(201)
      const { invite: code } = (await call(pairingInvites, '/pairing-invites', ipad, {})).body
      expect((await whileMoving(ipad, () => call(redeemInvite, '/pairing-invites/redeem', null, {
        invite: code, deviceName: 'Phone', deviceSecret: randomSecret()
      }))).status).toBe(202)
    }, 20_000)

    it('copes with a phone scanning the iPad\'s pairing code while its claim is scanned or confirmed', async () => {
      const { owner } = await twoRooms()
      for (let round = 0; round < 8; round++) {
        const ipad = await newNursery()
        const scan = async () => {
          const { invite: code } = (await call(pairingInvites, '/pairing-invites', ipad, {})).body
          return () => call(redeemInvite, '/pairing-invites/redeem', null, { invite: code, deviceName: 'Phone', deviceSecret: randomSecret() })
        }
        const claim = await makeCode(ipad)
        const first = await scan()
        const [claimed, paired] = await Promise.all([redeemClaim(owner, claim, { displayName: `Room ${round}` }), first()])
        expect([claimed.status, paired.status]).toEqual([202, 202])
        const { requestId } = claimed.body
        expect((await decideClaim(ipad, requestId)).status).toBe(200)

        const second = await scan()
        const [confirmed, late, again] = await Promise.all([
          decideClaim(owner, requestId), second(), call(pairingInvites, '/pairing-invites', ipad, {})
        ])
        expect(confirmed.body.status).toBe('approved')
        expect([202, 410]).toContain(late.status)
        // 401: the iPad's request was checked just as it moved, and it asks again.
        expect([201, 409, 401]).toContain(again.status)
        // Whoever scanned was asking to join a family that no longer exists.
        expect(await sql("select 1 from pairing_requests where household_id = $1 and status = 'pending'", [ipad.householdId])).toEqual([])
        expect(await sql('select 1 from pairing_invites where household_id = $1 and consumed_at is null and revoked_at is null and expires_at > now()', [ipad.householdId])).toEqual([])
        await sql('delete from api_rate_limits')
      }
    }, 30_000)
  })

  describe('the code an approver types', () => {
    const waiting = async (owner: Device) => {
      const { body } = await call(invites, '/family-invites', owner, { kind: 'member', role: 'caregiver' })
      const token = new URLSearchParams(new URL(body.link).hash.slice(1)).get('i')
      const joining = (await call(redeemInvite, '/pairing-invites/redeem', null, { invite: token, deviceName: 'Nana', deviceSecret: randomSecret() })).body
      const wrong = joining.fingerprint === '111 111' ? '222222' : '111111'
      return { id: joining.requestId as string, code: joining.fingerprint as string, wrong }
    }
    const approve = (who: Device, id: string, code: string) => call(requests, `/pairing-requests/${id}`, who, { action: 'approve', code })

    it('gets five tries, however the request ID is capitalized', async () => {
      const { owner } = await twoRooms()
      const { id, code, wrong } = await waiting(owner)
      const ids = [id, id.toUpperCase(), id.replace(/[a-f]/, letter => letter.toUpperCase()), id, id.toUpperCase()]
      const tried = []
      for (const each of ids) tried.push((await approve(owner, each, wrong)).status)
      expect(tried).toEqual([403, 403, 403, 403, 410])
      expect((await approve(owner, id.toUpperCase(), code)).status).toBe(404)
      expect(await sql("select key from api_rate_limits where key like 'approve-code:%'")).toEqual([{ key: `approve-code:${id}` }])
    })

    it('does not say it was turned down when someone else approved it at that moment', async () => {
      const { owner, maya } = await twoRooms()
      const { id, code, wrong } = await waiting(owner)
      for (let index = 0; index < 4; index++) await approve(owner, id, wrong)
      const plain = async (text: string, params?: unknown[]) => (await pool.query(text, params)).rows
      useQueryForTests(async (text, params) => {
        if (text.includes('decide_join_request')) {
          useQueryForTests(plain as never)
          await sql("select decide_join_request($1, $2, 'approve')", [id, maya.deviceId])
        }
        return await plain(text, params) as never
      })
      try {
        expect(await approve(owner, id, wrong)).toEqual({ status: 409, body: { error: 'Someone else has just approved this request.' } })
      } finally {
        useQueryForTests(plain as never)
      }
      expect(code).toBeTruthy()
    })
  })

  it('shows who is online in every room within one limit, even if a room does not answer', async () => {
    const { maya, leo, owner } = await twoRooms()
    const nana = await addPhone(maya, 'caregiver')
    const stuck = await enter(maya)
    await enter(nana, leo.monitorId)
    const answer = liveKit.listParticipants.getMockImplementation()!
    liveKit.listParticipants.mockImplementation(room => room === stuck ? new Promise(() => undefined) : answer(room))
    const started = Date.now()
    const { body } = await call(devices, '/family-devices', owner)
    expect(Date.now() - started).toBeLessThan(4500)
    expect(body.devices.find((device: Body) => device.id === nana.deviceId).online).toBe(true)
  }, 10_000)
})
