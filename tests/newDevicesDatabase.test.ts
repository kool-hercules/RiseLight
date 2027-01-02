// A new phone or nursery device waits before it may take away what was there
// before it, and the owner and admins hear of it. Against a real Postgres; runs
// only when MONITOR_TEST_DATABASE_URL points at a disposable database.
import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('livekit-server-sdk', async original => ({
  ...await original<typeof import('livekit-server-sdk')>(),
  RoomServiceClient: class {
    deleteRoom = async () => undefined
    listRooms = async () => []
    listParticipants = async () => []
    removeParticipant = async () => undefined
  }
}))

import { useQueryForTests } from '../netlify/functions/_lib/db'
import { useMarksForTests } from '../netlify/functions/_lib/familyMark'
import { useStartForTests } from '../netlify/functions/_lib/newDevices'
import { credentialHash, fingerprint } from '../netlify/functions/_lib/server'
import type { MemberRole } from '../netlify/functions/_lib/permissions'
import account from '../netlify/functions/account'
import familyDevices from '../netlify/functions/family-devices'
import nurseries from '../netlify/functions/nurseries'
import claims from '../netlify/functions/nursery-claims'
import requests from '../netlify/functions/pairing-requests'
import { migrate } from '../scripts/lib/migrations.mjs'
import { TOO_NEW } from '../types/monitor'
import { randomSecret } from '../utils/monitorSecurity'
import { transactionsOn } from './helpers/transactionsOn'
import { fakeMarks } from './helpers/fakeMarks'

const url = process.env.MONITOR_TEST_DATABASE_URL
// Postgres on a busy CI machine: a test can take longer than the usual 5 seconds.
vi.setConfig({ testTimeout: 20_000 })
const schema = `new_devices_${randomUUID().replace(/-/g, '')}`
const LONG_AGO = '2020-01-01T00:00:00Z'
const DAY = 86_400_000
let pool: pg.Pool

interface Device { deviceId: string; secret: string; joined: number }
interface Person extends Device { memberId: string }
interface Home { householdId: string; monitorId: string }

const sql = async <T = Record<string, any>>(text: string, params: unknown[] = []): Promise<T[]> => (await pool.query(text, params)).rows as T[]
const daysAgo = (days: number): Date => new Date(Date.now() - days * DAY)
/** The same by the database's clock, which also dates what happens in the family: this computer's can be some milliseconds ahead. */
const joinedAgo = async (days: number): Promise<Date> =>
  (await sql("select date_trunc('milliseconds', clock_timestamp() - make_interval(secs => $1)) as at", [days * DAY / 1000]))[0].at
const addDevice = async ({ householdId, monitorId }: Home, memberId: string | null, days: number, name = 'Phone'): Promise<Device> => {
  const secret = randomSecret()
  const joined = await joinedAgo(days)
  const [{ id }] = await sql(
    'insert into devices (household_id, monitor_id, member_id, display_name, kind, credential_hash, created_at) values ($1, $2, $3, $4, $5, $6, $7) returning id',
    [householdId, monitorId, memberId, name, memberId ? 'member' : 'nursery', credentialHash(secret), joined])
  return { deviceId: id, secret, joined: joined.getTime() }
}
const addRoom = async (householdId: string, name: string): Promise<Home> => {
  const [{ id }] = await sql('insert into monitors (household_id, room_name, display_name) values ($1, new_monitor_room_name(), $2) returning id', [householdId, name])
  return { householdId, monitorId: id }
}
const newHome = async (): Promise<Home> => addRoom((await sql('insert into households default values returning id'))[0].id, 'Nursery')
const addPerson = async (home: Home, role: MemberRole, days: number, name: string = role): Promise<Person> => {
  const [{ id }] = await sql('insert into members (household_id, display_name, access_role, created_at) values ($1, $2, $3, $4) returning id', [home.householdId, name, role, await joinedAgo(days)])
  return { memberId: id, ...await addDevice(home, id, days, `${name}'s phone`) }
}
/** A nursery device that joined the family with a claim: its own row is older. */
const addIpad = async (home: Home, by: Person, days: number, kind = 'nursery_added'): Promise<Device> => {
  const device = await addDevice(home, null, 400)
  const joined = await joinedAgo(days)
  await sql(`insert into family_events (household_id, at, actor_member_id, actor_device_id, kind, subject_device_id, detail) values ($1, $2, $3, $4, $5, $6, $7)`,
    [home.householdId, joined, by.memberId, by.deviceId, kind, device.deviceId, { nurseryId: home.monitorId, name: 'x' }])
  return { ...device, joined: joined.getTime() }
}
/** Everybody there for a year. */
const oldFamily = async () => {
  const home = await newHome()
  const ipad = await addDevice(home, null, 400)
  return { home, ipad, owner: await addPerson(home, 'owner', 399, 'Sam'), admin: await addPerson(home, 'admin', 300, 'Alex'), caregiver: await addPerson(home, 'caregiver', 200, 'Nana') }
}

let address = 0
const call = async (handler: (request: Request, context: never) => Promise<Response>, path: string, device: Device, body?: unknown, method = body === undefined ? 'GET' : 'POST') => {
  const response = await handler(new Request(`https://riselight.test${path}`, {
    method, body: body === undefined ? undefined : JSON.stringify(body),
    headers: { ...(body !== undefined && { 'content-type': 'application/json' }), authorization: `Device ${device.deviceId}.${device.secret}`, 'x-riselight-client': 'riselight-web; api=2' }
  }), { ip: `10.3.${address >> 8}.${address++ & 255}` } as never)
  return { status: response.status, body: await response.json() as any }
}
const revoke = (by: Device, target: Device, extra = '') => call(familyDevices, `/family-devices/${target.deviceId}${extra}`, by, undefined, 'DELETE')
const removePerson = (by: Device, memberId: string) => call(familyDevices, `/family-devices?member=${memberId}`, by, undefined, 'DELETE')
const removeRoom = (by: Device, home: Home) => call(nurseries, `/nurseries/${home.monitorId}`, by, undefined, 'DELETE')
const list = async (by: Device) => (await call(nurseries, '/nurseries', by)).body
const watches = async (device: Device) => (await call(nurseries, '/nurseries', device)).status === 200
const waits = (device: Device) => ({
  status: 409,
  body: { error: TOO_NEW, reason: 'too_new', until: new Date(Math.floor((device.joined + 7 * DAY) / 1000) * 1000).toISOString().replace('.000Z', 'Z') }
})
/** Somebody waiting to be let in. */
const asks = async (home: Home, by: Person | null, purpose: 'nursery_pairing' | 'member' | 'device', { role, target }: { role?: MemberRole; target?: string } = {}) => {
  const [{ id: inviteId }] = await sql(
    `insert into pairing_invites (household_id, monitor_id, created_by_device_id, created_by_member_id, invite_hash, expires_at, purpose, grant_role, target_member_id)
     values ($1, $2, coalesce($3, (select id from devices where household_id = $1 and kind = 'nursery' limit 1)), $4, $5, now() + interval '1 hour', $6, $7, $8) returning id`,
    [home.householdId, home.monitorId, by?.deviceId ?? null, by?.memberId ?? null, credentialHash(randomSecret()), purpose, role ?? null, target ?? null])
  const id = randomUUID()
  const code = fingerprint('x', id)
  await sql(
    `insert into pairing_requests (id, invite_id, household_id, monitor_id, display_name, requested_credential_hash, fingerprint, purpose, device_kind, expires_at)
     values ($1, $2, $3, $4, 'New phone', $5, $6, $7, 'member', now() + interval '1 hour')`, [id, inviteId, home.householdId, home.monitorId, credentialHash(randomSecret()), code, purpose])
  return { id, code }
}
const approve = (by: Device, { id, code }: { id: string; code: string }) => call(requests, `/pairing-requests/${id}`, by, { action: 'approve', code })

describe.skipIf(!url)('a device that has just joined a family', () => {
  beforeAll(async () => {
    Object.assign(process.env, {
      CREDENTIAL_PEPPER: 'integration-test-pepper-with-enough-entropy',
      LIVEKIT_URL: 'wss://riselight-test.livekit.cloud', LIVEKIT_API_KEY: 'test-key', LIVEKIT_API_SECRET: 'test-secret-that-is-long-enough-for-hmac'
    })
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
    useQueryForTests(null)
    await pool?.query(`drop schema ${schema} cascade`)
    await pool?.end()
  })
  beforeEach(async () => {
    useStartForTests(LONG_AGO)
    await sql('delete from api_rate_limits')
  })

  describe('waits 7 days', () => {
    it('before a phone may remove people and phones that were there before it', async () => {
      const { home, owner, admin, caregiver } = await oldFamily()
      const phone = await addDevice(home, owner.memberId, 6.9)
      expect(await revoke(phone, owner)).toEqual(waits(phone))
      expect(await revoke(phone, owner, '?keep=1')).toEqual(waits(phone))
      expect(await revoke(phone, admin)).toEqual(waits(phone))
      expect(await revoke(phone, caregiver)).toEqual(waits(phone))
      expect(await removePerson(phone, admin.memberId)).toEqual(waits(phone))
      expect(await removePerson(phone, caregiver.memberId)).toEqual(waits(phone))
      expect(await call(account, '/account', phone, { action: 'disconnect', memberId: admin.memberId })).toEqual(waits(phone))
      for (const device of [owner, admin, caregiver]) expect(await watches(device)).toBe(true)
      expect(await sql("select id from family_events where household_id = $1 and (kind like '%remove%' or kind like '%revoke%')", [home.householdId])).toEqual([])

      await sql("update devices set created_at = now() - interval '7 days 1 minute' where id = $1", [phone.deviceId])
      expect((await removePerson(phone, caregiver.memberId)).status).toBe(200)
      expect((await revoke(phone, owner)).status).toBe(200)
    })

    it('before a nursery device may, also one whose own row is old', async () => {
      const { home, owner, caregiver } = await oldFamily()
      const attic = await addIpad(await addRoom(home.householdId, 'Attic'), owner, 3)
      expect(await revoke(attic, owner)).toEqual(waits(attic))
      expect(await revoke(attic, caregiver)).toEqual(waits(attic))
      expect(await watches(owner)).toBe(true)
    })

    it('before a phone may remove a room or put another iPad in it', async () => {
      const { home, owner } = await oldFamily()
      const attic = await addRoom(home.householdId, 'Attic')
      await addIpad(attic, owner, 30)
      const phone = await addDevice(home, owner.memberId, 1)
      expect(await removeRoom(phone, attic)).toEqual(waits(phone))

      const other = await newHome()
      const ipad = await addDevice(other, null, 0)
      const claimed = async (body: object, by: Device = phone) => {
        const { body: { claim } } = await call(claims, '/nursery-claims', ipad, {})
        return call(claims, '/nursery-claims/redeem', by, { claim, ...body })
      }
      expect(await claimed({ replaceNurseryId: attic.monitorId })).toEqual(waits(phone))
      // Asked by way of an older server, or before the rule: refused at the last step too.
      useStartForTests('infinity')
      const { body: { requestId } } = await claimed({ replaceNurseryId: attic.monitorId })
      expect((await call(claims, `/nursery-claims/${requestId}`, ipad, { action: 'approve' })).body).toEqual({ status: 'confirm' })
      useStartForTests(LONG_AGO)
      expect(await call(claims, `/nursery-claims/${requestId}`, phone, { action: 'approve' })).toEqual(waits(phone))
      // A new room takes nothing from anybody.
      const added = await claimed({ displayName: 'Cellar' })
      await call(claims, `/nursery-claims/${added.body.requestId}`, ipad, { action: 'approve' })
      expect((await call(claims, `/nursery-claims/${added.body.requestId}`, phone, { action: 'approve' })).body).toMatchObject({ status: 'approved' })
      expect((await revoke(ipad, owner)).status).toBe(409)
    })

    it('before a nursery device may let in an owner or an admin, and takes up no try for it', async () => {
      const { home, owner, admin, caregiver, ipad } = await oldFamily()
      const attic = await addIpad(await addRoom(home.householdId, 'Attic'), owner, 3)
      for (const request of [
        await asks(home, owner, 'member', { role: 'admin' }), await asks(home, owner, 'device', { target: owner.memberId }), await asks(home, admin, 'device', { target: admin.memberId })
      ]) {
        expect(await approve(attic, request)).toEqual(waits(attic))
        expect((await call(familyDevices, '/family-devices', attic)).body.pending.find((item: any) => item.id === request.id).approvableFrom).toBeTruthy()
        expect((await approve(ipad, request)).status).toBe(200)
      }
      expect(await sql("select key from api_rate_limits where key like 'approve-code:%' and hits > 1")).toEqual([])
      expect((await approve(attic, await asks(home, null, 'nursery_pairing'))).body).toMatchObject({ status: 'approved', role: 'viewer' })
      expect((await approve(attic, await asks(home, owner, 'member', { role: 'caregiver' }))).status).toBe(200)
      expect((await approve(attic, await asks(home, caregiver, 'device', { target: caregiver.memberId }))).status).toBe(200)

      // Without an owner, the next one let in on a nursery device becomes it.
      await sql('update members set removed_at = now() where id = $1', [owner.memberId])
      await sql('update devices set revoked_at = now() where id = $1', [owner.deviceId])
      const next = await asks(home, null, 'nursery_pairing')
      expect(await approve(attic, next)).toEqual(waits(attic))
      expect((await approve(ipad, next)).body).toMatchObject({ status: 'approved', role: 'owner' })
    })

    it('before a phone may take the phone of an admin who is newer still', async () => {
      const { home, owner } = await oldFamily()
      const phone = await addDevice(home, owner.memberId, 2)
      const boss = await addPerson(home, 'admin', 1, 'Boss')
      expect(await revoke(phone, boss)).toEqual(waits(phone))
      expect(await watches(boss)).toBe(true)
    })

    it('also while the only one there before it waits too', async () => {
      const { home, owner, ipad, admin } = await oldFamily()
      for (const { deviceId } of [owner, ipad, admin]) await sql('update devices set revoked_at = now() where id = $1', [deviceId])
      const first = await addDevice(home, owner.memberId, 3)
      const boss = await addPerson(home, 'admin', 2, 'Boss')
      const phone = await addDevice(home, owner.memberId, 1)
      expect(await removePerson(phone, boss.memberId)).toEqual(waits(phone))
      expect((await removePerson(first, boss.memberId)).status).toBe(200)
    })

    it('by how things are once it is its turn', async () => {
      const { home, owner, ipad, admin } = await oldFamily()
      for (const { deviceId } of [owner, ipad]) await sql('update devices set revoked_at = now() where id = $1', [deviceId])
      const phone = await addDevice(home, owner.memberId, 1)
      const other = await pool.connect()
      try {
        await other.query('begin')
        await other.query('select lock_family_actor($1)', [admin.deviceId])
        const removal = removePerson(phone, admin.memberId)
        await vi.waitFor(async () => expect(await sql("select 1 from pg_stat_activity where wait_event_type = 'Lock' and query like '%lock_family_actor%' or wait_event_type = 'Lock' and query like '%remove_member%'")).toHaveLength(1), 5000)
        await other.query('update devices set revoked_at = null where id = $1', [ipad.deviceId])
        await other.query('commit')
        expect(await removal).toEqual(waits(phone))
      } finally {
        other.release()
      }
    })

    it('an iPad too, by how things are once it approves', async () => {
      const { home, owner, admin, ipad } = await oldFamily()
      const request = await asks(home, owner, 'member', { role: 'admin' })
      const attic = await addIpad(await addRoom(home.householdId, 'Attic'), owner, 3)
      for (const { deviceId } of [owner, admin]) await sql('update devices set created_at = now() where id = $1', [deviceId])
      await sql('update devices set revoked_at = now() where id = $1', [ipad.deviceId])
      const other = await pool.connect()
      try {
        await other.query('begin')
        await other.query('select lock_family_actor($1)', [owner.deviceId])
        const approval = approve(attic, request)
        await vi.waitFor(async () => expect(await sql("select 1 from pg_stat_activity where wait_event_type = 'Lock' and (query like '%lock_family_actor%' or query like '%decide_join_request%')")).toHaveLength(1), 5000)
        await other.query('update devices set revoked_at = null where id = $1', [ipad.deviceId])
        await other.query('commit')
        expect(await approval).toEqual(waits(attic))
      } finally {
        other.release()
      }
    })

    it('and says when in every list, without hiding what it will be able to do', async () => {
      const { home, owner, admin } = await oldFamily()
      await addIpad(await addRoom(home.householdId, 'Attic'), owner, 30)
      const phone = await addDevice(home, owner.memberId, 1)
      const newer = await addPerson(home, 'caregiver', 0, 'Uncle')
      const at = new Date(phone.joined + 7 * DAY).toISOString()
      const { devices } = (await call(familyDevices, '/family-devices', phone)).body
      const of = (device: Device) => devices.find((item: any) => item.id === device.deviceId)
      expect(of(owner)).toMatchObject({ canRevoke: true, removableFrom: at })
      expect(of(admin)).toMatchObject({ canRevoke: true, canRemoveMember: true, removableFrom: at, memberRemovableFrom: at })
      expect(of(newer).removableFrom ?? of(newer).memberRemovableFrom).toBeUndefined()
      expect(of(phone).removableFrom).toBeUndefined()
      expect((await list(phone)).nurseries.map((item: any) => item.removableFrom)).toEqual([at, at])
      expect((await call(account, '/account', phone)).body.devices.map((item: any) => item.removableFrom)).toEqual([at, undefined])
      for (const device of [owner, admin]) {
        expect(JSON.stringify([(await call(familyDevices, '/family-devices', device)).body, await list(device)])).not.toContain('emovableFrom')
      }
    })

    it('but not for what came after it, for itself, or what its person may not do anyway', async () => {
      const { home, owner, caregiver, admin } = await oldFamily()
      const phone = await addDevice(home, owner.memberId, 2)
      const uncle = await addPerson(home, 'caregiver', 1, 'Uncle')
      const second = await addDevice(home, owner.memberId, 1)
      expect((await removePerson(phone, uncle.memberId)).status).toBe(200)
      expect((await revoke(phone, second)).status).toBe(200)
      const attic = await addRoom(home.householdId, 'Attic')
      await addIpad(attic, owner, 1)
      expect((await removeRoom(phone, attic)).status).toBe(200)
      // Newer, but an admin.
      const boss = await addPerson(home, 'admin', 1, 'Boss')
      expect(await removePerson(phone, boss.memberId)).toEqual(waits(phone))

      const nanas = await addDevice(home, caregiver.memberId, 1)
      expect((await removePerson(nanas, admin.memberId)).status).toBe(403)
      expect((await revoke(nanas, admin)).status).toBe(403)
      expect((await call(account, '/account', phone, { action: 'sign_out' })).status).toBe(200)
    })
  })

  describe('on a page left open, which mostly asks without the database', () => {
    beforeEach(() => useMarksForTests(fakeMarks()))
    afterEach(() => {
      useMarksForTests(null)
      vi.restoreAllMocks()
    })
    const look = async (device: Device, pass?: string) => (await nurseries(new Request('https://riselight.test/nurseries', {
      headers: { authorization: `Device ${device.deviceId}.${device.secret}`, ...(pass && { 'x-riselight-pass': pass }) }
    }), { ip: '10.4.0.1' } as never)).json() as Promise<any>
    /** Ten past the next full hour. */
    const start = () => vi.spyOn(Date, 'now').mockReturnValue((Math.floor(Date.now() / 3_600_000) + 1) * 3_600_000 + 600_000)

    it('is told of at the next look, also late in the hour', async () => {
      const clock = start()
      const { home, owner, admin } = await oldFamily()
      const { pass } = await look(admin)
      clock.mockReturnValue(Date.now() + 40 * 60_000)
      const before = await look(admin, pass)
      expect([before.presence !== undefined, before.nurseries]).toEqual([true, undefined])
      expect((await approve(owner, await asks(home, owner, 'member', { role: 'caregiver' }))).status).toBe(200)
      expect((await look(admin, before.pass)).newAdditions).toMatchObject([{ kind: 'member_joined', name: 'New phone' }])
    })

    it('waits its 7 days whatever pass it has, and no longer', async () => {
      start()
      const { home, owner } = await oldFamily()
      const attic = await addRoom(home.householdId, 'Attic')
      await addIpad(attic, owner, 30)
      const phone = await addDevice(home, owner.memberId, 6.9)
      const list = await look(phone)
      // The page itself knows from this when the wait is over.
      expect(Date.parse(list.nurseries.find((room: any) => room.id === attic.monitorId).removableFrom)).toBe(phone.joined + 7 * DAY)
      expect((await look(phone, list.pass)).presence).toBeDefined()
      expect(await removeRoom(phone, attic)).toEqual(waits(phone))
      await sql("update devices set created_at = now() - interval '7 days 1 minute' where id = $1", [phone.deviceId])
      expect((await removeRoom(phone, attic)).status).toBe(200)
    })
  })

  describe('doesn’t wait', () => {
    it('a family that is being set up: its first phone and first iPad wait for nothing', async () => {
      const home = await newHome()
      const ipad = await addDevice(home, null, 0.02)
      expect((await approve(ipad, await asks(home, null, 'nursery_pairing'))).body).toMatchObject({ role: 'owner' })
      const [{ id }] = await sql("select id from devices where household_id = $1 and kind = 'member'", [home.householdId])
      expect((await revoke(ipad, { deviceId: id } as Device)).status).toBe(200)

      const other = await newHome()
      await addDevice(other, null, 0.03)
      const owner = await addPerson(other, 'owner', 0.02)
      const admin = await addPerson(other, 'admin', 0.01)
      expect((await removePerson(owner, admin.memberId)).status).toBe(200)
    })

    it('the oldest, in a family whose devices are all new', async () => {
      const home = await newHome()
      await sql('update devices set revoked_at = now() where id = $1', [(await addDevice(home, null, 6)).deviceId])
      const first = await addPerson(home, 'owner', 6)
      await sql('update devices set revoked_at = now() where id = $1', [first.deviceId])
      const ipad = await addIpad(home, first, 3, 'nursery_replaced')
      const phone = await addDevice(home, first.memberId, 2)
      const admin = await addPerson(home, 'admin', 1)
      expect(await removePerson(phone, admin.memberId)).toEqual(waits(phone))
      expect((await call(familyDevices, '/family-devices', ipad)).body.devices.some((item: any) => item.removableFrom ?? item.memberRemovableFrom)).toBe(false)
      expect((await revoke(ipad, admin)).status).toBe(200)
      expect((await revoke(ipad, phone)).status).toBe(200)
    })

    it('when the only older device is the one that got lost', async () => {
      const { home, ipad, owner, admin, caregiver } = await oldFamily()
      for (const { deviceId } of [ipad, admin, caregiver]) await sql('update devices set revoked_at = now() where id = $1', [deviceId])
      const phone = await addDevice(home, owner.memberId, 0)
      expect((await revoke(phone, owner)).status).toBe(200)
      expect(await watches(owner)).toBe(false)
    })

    it('when the only older phone is that of the person to remove, or an iPad whose room is gone', async () => {
      const { home, ipad, owner, admin, caregiver } = await oldFamily()
      for (const { deviceId } of [owner, caregiver]) await sql('update devices set revoked_at = now() where id = $1', [deviceId])
      const phone = await addDevice(home, owner.memberId, 0)
      expect(await removePerson(phone, admin.memberId)).toEqual(waits(phone))
      await sql('update monitors set removed_at = now() where id = (select monitor_id from devices where id = $1)', [ipad.deviceId])
      expect((await removePerson(phone, admin.memberId)).status).toBe(200)
    })

    it('when no older phone is left to replace a broken iPad', async () => {
      const { home, owner, admin } = await oldFamily()
      for (const { deviceId } of [owner, admin]) await sql('update devices set revoked_at = now() where id = $1', [deviceId])
      const phone = await addDevice(home, owner.memberId, 0)
      expect((await list(phone)).nurseries[0].removableFrom).toBeUndefined()
    })

    it('whoever was there when the rule began', async () => {
      const { home, owner, admin } = await oldFamily()
      useStartForTests(daysAgo(2).toISOString())
      const phone = await addDevice(home, owner.memberId, 3)
      const later = await addDevice(home, owner.memberId, 1)
      expect(await removePerson(later, admin.memberId)).toEqual(waits(later))
      expect((await removePerson(phone, admin.memberId)).status).toBe(200)
    })
  })

  describe('is told of', () => {
    const told = async (device: Device) => ((await list(device)).newAdditions ?? []) as any[]
    const join = async (home: Home, by: Person, name: string, kind = 'member_joined', role: MemberRole = 'caregiver') => {
      const person = await addPerson(home, role, 0, name)
      const [{ id }] = await sql(
        `insert into family_events (household_id, actor_member_id, actor_device_id, kind, subject_member_id, subject_device_id) values ($1, $2, $3, $4, $5, $6) returning id`,
        [home.householdId, by.memberId, by.deviceId, kind, person.memberId, person.deviceId])
      return { ...person, eventId: Number(id) }
    }
    const note = (device: Device, additionId: number) => call(account, '/account', device, { action: 'noted', additionId })

    it('the owner and every admin, each until they have answered', async () => {
      const { home, owner, admin, caregiver, ipad } = await oldFamily()
      const second = await addDevice(home, owner.memberId, 100)
      const uncle = await join(home, owner, 'Uncle')
      expect(await told(owner)).toEqual([{
        id: uncle.eventId, kind: 'member_joined', at: expect.any(String), name: 'Uncle\'s phone', person: 'Uncle', role: 'caregiver', provider: null,
        by: 'Sam\'s phone', here: true, gone: false, remove: { phone: uncle.deviceId }
      }])
      expect(await told(admin)).toMatchObject([{ id: uncle.eventId, here: false }])
      for (const device of [caregiver, uncle, ipad]) expect(await told(device)).toEqual([])

      // On the phone that let it in, an answer is for that phone.
      await note(owner, uncle.eventId)
      expect(await told(second)).toHaveLength(1)
      await note(second, uncle.eventId)
      await note(second, uncle.eventId)
      expect([await told(owner), await told(second)]).toEqual([[], []])
      expect(await told(admin)).toHaveLength(1)
      // Nor on one that joined later.
      const later = await addDevice(home, admin.memberId, -0.001)
      await note(later, uncle.eventId)
      expect(await told(admin)).toHaveLength(1)
      await note(caregiver, uncle.eventId)
      expect(await sql("select id from family_events where household_id = $1 and kind = 'addition_confirmed'", [home.householdId])).toHaveLength(1)
    })

    it('with what can be done about it', async () => {
      const { home, ipad, owner, admin } = await oldFamily()
      const attic = await addRoom(home.householdId, 'Attic')
      await addIpad(attic, owner, 0)
      await sql('update devices set revoked_at = now() where id = $1', [ipad.deviceId])
      await addIpad(home, owner, 0, 'nursery_replaced')
      const boss = await join(home, owner, 'Boss', 'member_joined', 'admin')
      const gone = await join(home, owner, 'Uncle')
      await revoke(owner, gone)
      expect((await told(admin)).map(({ kind, name, gone, remove }) => ({ kind, name, gone, remove }))).toEqual([
        { kind: 'nursery_added', name: 'Attic', gone: false, remove: { nursery: attic.monitorId } },
        { kind: 'nursery_replaced', name: 'Nursery', gone: false, remove: null },
        { kind: 'member_joined', name: 'Boss\'s phone', gone: false, remove: null },
        { kind: 'member_joined', name: 'Uncle\'s phone', gone: true, remove: null }
      ])
      expect((await told(owner))[2].remove).toEqual({ phone: boss.deviceId })
      // Nobody hears of what was there before them.
      expect((await told(boss)).map(({ name }) => name)).toEqual(['Uncle\'s phone'])
    })

    it('by an answer for everybody only from a phone that was there before it came', async () => {
      const { home, owner, admin } = await oldFamily()
      const uncle = await join(home, owner, 'Uncle')
      await sql("update family_events set at = now() - interval '20 days' where id = $1", [uncle.eventId])
      const later = await addDevice(home, admin.memberId, 10)
      await note(later, uncle.eventId)
      expect(await told(admin)).toHaveLength(1)
      await sql("update devices set created_at = now() - interval '30 days' where id = $1", [later.deviceId])
      await note(later, uncle.eventId)
      expect(await told(admin)).toEqual([])
    })

    it('the newest, if there are too many to send at once', async () => {
      const { home, owner } = await oldFamily()
      const uncle = await join(home, owner, 'Uncle')
      await sql(`insert into family_events (household_id, actor_member_id, actor_device_id, kind, subject_member_id, subject_device_id)
                 select household_id, actor_member_id, actor_device_id, kind, subject_member_id, subject_device_id from family_events, generate_series(1, 60) where id = $1`, [uncle.eventId])
      const last = await join(home, owner, 'Aunt')
      const all = await told(owner)
      expect(all).toHaveLength(50)
      expect(all.at(-1).id).toBe(last.eventId)
    })

    it('those still linked, however many came and went since', async () => {
      const { home, owner } = await oldFamily()
      const linked = await join(home, owner, 'Uncle')
      const gone = await join(home, owner, 'Aunt')
      await sql('update devices set revoked_at = now() where id = $1', [gone.deviceId])
      await sql(`insert into family_events (household_id, actor_member_id, actor_device_id, kind, subject_member_id, subject_device_id)
                 select household_id, actor_member_id, actor_device_id, kind, subject_member_id, subject_device_id from family_events, generate_series(1, 60) where id = $1`, [gone.eventId])
      const all = await told(owner)
      expect(all).toHaveLength(50)
      expect(all[0]).toMatchObject({ id: linked.eventId, gone: false })
      const ids = all.map(({ id }) => id)
      expect(ids).toEqual([...ids].sort((a, b) => a - b))
    })

    it('with an account’s notice only what that names: no device that is gone, and no other account', async () => {
      const { home, owner, admin } = await oldFamily()
      for (const { memberId } of [owner, admin]) {
        const [{ id }] = await sql('insert into accounts default values returning id')
        await sql("insert into account_identities (account_id, provider, subject) values ($1, 'google', $2)", [id, randomUUID()])
        await sql('update members set account_id = $1 where id = $2', [id, memberId])
      }
      const event = async (kind: string, by: string, memberId: string, deviceId: string) => Number((await sql(
        `insert into family_events (household_id, actor_device_id, kind, subject_member_id, subject_device_id, detail)
         values ($1, $2, $3, $4, $5, '{"provider":"google"}') returning id`, [home.householdId, by, kind, memberId, deviceId]))[0].id)
      const root = await event('account_connected', admin.deviceId, admin.memberId, admin.deviceId)
      const [here, left] = [await addDevice(home, admin.memberId, 0), await addDevice(home, admin.memberId, 0)]
      const signedIn = await event('device_signed_in', here.deviceId, admin.memberId, here.deviceId)
      const signedOut = await event('device_signed_in', left.deviceId, admin.memberId, left.deviceId)
      await sql('update devices set revoked_at = now() where id = $1', [left.deviceId])
      const owners = await addDevice(home, owner.memberId, 0)
      const added = await event('device_added', here.deviceId, owner.memberId, owners.deviceId)
      const another = await event('account_connected', owners.deviceId, owner.memberId, owners.deviceId)
      expect((await told(admin)).map(({ id, listedIn }) => ({ id, listedIn }))).toEqual([
        { id: signedIn, listedIn: [root] }, { id: signedOut, listedIn: undefined }, { id: added, listedIn: [root] }, { id: another, listedIn: undefined }
      ])
    })

    it('not what was there before the rule', async () => {
      const { home, owner, admin } = await oldFamily()
      await join(home, owner, 'Uncle')
      useStartForTests(new Date(Date.now() + DAY).toISOString())
      expect(await told(admin)).toEqual([])
    })

    it('an admin also of the owner’s account, and the owner of who came in with it, with the notice that names them', async () => {
      const { home, owner, admin, caregiver } = await oldFamily()
      const second = await addDevice(home, owner.memberId, 100)
      const [{ id: accountId }] = await sql('insert into accounts default values returning id')
      await sql("insert into account_identities (account_id, provider, subject) values ($1, 'google', $2)", [accountId, randomUUID()])
      await sql('update members set account_id = $1 where id = $2', [accountId, owner.memberId])
      const event = async (kind: string, actor: string, subject: string) => Number((await sql(
        `insert into family_events (household_id, actor_member_id, actor_device_id, kind, subject_member_id, subject_device_id, detail)
         values ($1, $2, $3, $4, $2, $5, '{"provider":"google"}') returning id`, [home.householdId, owner.memberId, actor, kind, subject]))[0].id)
      const connected = await event('account_connected', owner.deviceId, owner.deviceId)
      const phone = await addDevice(home, owner.memberId, 0, 'New phone')
      const signedIn = await event('device_signed_in', phone.deviceId, phone.deviceId)

      expect(await told(admin)).toMatchObject([
        { id: connected, kind: 'account_connected', person: 'Sam', provider: 'google', gone: false, remove: null },
        { id: signedIn, kind: 'device_signed_in', name: 'New phone', provider: 'google', by: null, remove: null }
      ])
      expect(await told(caregiver)).toEqual([])
      expect((await list(second)).newConnections).toMatchObject([{ id: connected }])
      expect(await told(second)).toMatchObject([{ id: signedIn, listedIn: [connected] }])
      expect((await told(admin)).some(item => 'listedIn' in item)).toBe(false)
      // Once the account is known, what signs in with it is told by itself.
      await call(account, '/account', second, { action: 'confirm', connectionId: connected })
      const [alone] = await told(second)
      expect(alone).toMatchObject({ id: signedIn, remove: { phone: phone.deviceId } })
      expect(alone).not.toHaveProperty('listedIn')
    })

    it('not again what somebody has just undone', async () => {
      const { home, owner, admin } = await oldFamily()
      const second = await addDevice(home, owner.memberId, 100)
      const [{ id: accountId }] = await sql('insert into accounts default values returning id')
      await sql("insert into account_identities (account_id, provider, subject) values ($1, 'google', $2)", [accountId, randomUUID()])
      await sql('update members set account_id = $1 where id = $2', [accountId, owner.memberId])
      const [{ id }] = await sql(
        `insert into family_events (household_id, actor_member_id, actor_device_id, kind, subject_member_id, subject_device_id, detail)
         values ($1, $2, $3, 'account_connected', $2, $3, '{"provider":"google"}') returning id`, [home.householdId, owner.memberId, owner.deviceId])
      const phone = await addDevice(home, owner.memberId, 0, 'New phone')
      await sql(`insert into family_events (household_id, actor_member_id, actor_device_id, kind, subject_member_id, subject_device_id, detail)
                 values ($1, $2, $3, 'device_signed_in', $2, $3, '{"provider":"google"}')`, [home.householdId, owner.memberId, phone.deviceId])
      // A new phone may undo it too: that is what it is for.
      const fresh = await addDevice(home, owner.memberId, 1)
      expect((await call(account, '/account', fresh, { action: 'undo', connectionId: Number(id) })).status).toBe(200)
      expect(await watches(phone)).toBe(false)
      // It still waits itself, so this is not an answer for that person's other phones.
      expect(await told(second)).toMatchObject([{ kind: 'device_signed_in', gone: true }])
      expect(await told(admin)).toMatchObject([{ kind: 'device_signed_in', gone: true }])
    })

    it('and an answer on a phone that still waits is for that phone', async () => {
      const { home, owner, admin } = await oldFamily()
      const phone = await addDevice(home, owner.memberId, 1)
      const uncle = await join(home, admin, 'Uncle')
      await note(phone, uncle.eventId)
      expect(await told(owner)).toHaveLength(1)
      await sql("update devices set created_at = now() - interval '8 days' where id = $1", [phone.deviceId])
      await note(phone, uncle.eventId)
      expect(await told(owner)).toEqual([])
    })
  })
})
