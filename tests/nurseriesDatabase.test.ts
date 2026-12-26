// Several nurseries in one family, against a real Postgres: which rooms a
// media token opens, the nursery list and renaming. Runs only when
// MONITOR_TEST_DATABASE_URL points at a disposable database (CI provides one).
import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const liveKit = vi.hoisted(() => ({
  deleteRoom: vi.fn(async () => undefined),
  listParticipants: vi.fn(async (_room: string) => [] as { identity: string; joinedAt?: bigint; attributes?: Record<string, string> }[]),
  updateRoomMetadata: vi.fn(async (_room: string, _metadata: string) => undefined)
}))

vi.mock('livekit-server-sdk', async original => ({
  ...await original<typeof import('livekit-server-sdk')>(),
  RoomServiceClient: class {
    deleteRoom = liveKit.deleteRoom
    listParticipants = liveKit.listParticipants
    updateRoomMetadata = liveKit.updateRoomMetadata
  }
}))

import { useQueryForTests, type Transaction } from '../netlify/functions/_lib/db'
import { credentialHash } from '../netlify/functions/_lib/server'
import type { MemberRole } from '../netlify/functions/_lib/permissions'
import family from '../netlify/functions/family-devices'
import mediaToken from '../netlify/functions/media-token'
import nurseries from '../netlify/functions/nurseries'
import { migrate } from '../scripts/lib/migrations.mjs'
import type { NurseryList } from '../types/monitor'
import { randomSecret } from '../utils/monitorSecurity'

const url = process.env.MONITOR_TEST_DATABASE_URL
const schema = `nurseries_test_${randomUUID().replace(/-/g, '')}`
let pool: pg.Pool

const context = { ip: '10.0.0.1' } as never
interface Device { deviceId: string; secret: string; memberId: string | null }
interface Room { id: string; roomName: string; camera: Device }
interface Family { householdId: string; rooms: Room[] }

const one = async (sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows[0]
const auth = (device: Device) => ({ authorization: `Device ${device.deviceId}.${device.secret}` })
const post = (path: string, body: unknown, device: Device) => new Request(`https://riselight.test${path}`, {
  method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...auth(device) }
})

const addDevice = async (householdId: string, monitorId: string, memberId: string | null): Promise<Device> => {
  const secret = randomSecret()
  const { id } = await one(
    `insert into devices (household_id, monitor_id, member_id, display_name, kind, credential_hash)
     values ($1, $2, $3, 'Device', $4, $5) returning id`,
    [householdId, monitorId, memberId, memberId ? 'member' : 'nursery', credentialHash(secret)])
  return { deviceId: id, secret, memberId }
}

const newFamily = async (...names: string[]): Promise<Family> => {
  const { id: householdId } = await one('insert into households default values returning id')
  const rooms: Room[] = []
  for (const [index, name] of names.entries()) {
    const row = await one(
      `insert into monitors (household_id, room_name, display_name, sort_order)
       values ($1, new_monitor_room_name(), $2, $3) returning id, room_name`, [householdId, name, index])
    rooms.push({ id: row.id, roomName: row.room_name, camera: await addDevice(householdId, row.id, null) })
  }
  return { householdId, rooms }
}

/** A phone whose home nursery is the first allowed room. */
const addMember = async (home: Family, role: MemberRole, scope: Room[] = []): Promise<Device> => {
  const { id } = await one(
    `insert into members (household_id, display_name, access_role) values ($1, $2, $3) returning id`, [home.householdId, role, role])
  for (const room of scope) await pool.query('insert into member_nurseries (member_id, monitor_id) values ($1, $2)', [id, room.id])
  return addDevice(home.householdId, (scope[0] ?? home.rooms[0]).id, id)
}

const token = async (device: Device, body: unknown = {}) => {
  const response = await mediaToken(post('/media-token', body, device), context)
  const payload = await response.json() as { token?: string; nursery?: { id: string; displayName: string }; nurseryCount?: number }
  const room = payload.token
    ? (JSON.parse(Buffer.from(payload.token.split('.')[1], 'base64url').toString('utf8')) as { video: { room: string } }).video.room
    : null
  return { status: response.status, room, payload }
}
const list = async (device: Device): Promise<NurseryList> =>
  (await nurseries(new Request('https://riselight.test/nurseries', { headers: auth(device) }), context)).json() as Promise<NurseryList>
const identify = (device: Device, id: string) => nurseries(post(`/nurseries/${id}`, { identify: true }, device), context)
const rename = (device: Device, id: string, displayName: unknown) => nurseries(post(`/nurseries/${id}`, { displayName }, device), context)

const inTransaction: Transaction = async statements => {
  const client = await pool.connect()
  try {
    await client.query('begin')
    const rows = []
    for (const [text, params] of statements) rows.push((await client.query(text, params)).rows)
    await client.query('commit')
    return rows
  } catch (error) {
    await client.query('rollback')
    throw error
  } finally {
    client.release()
  }
}

describe.skipIf(!url)('nurseries on Postgres', () => {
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
    useQueryForTests(async (text, params) => (await pool.query(text, params)).rows, inTransaction)
  })
  afterAll(async () => {
    useQueryForTests(null)
    await pool?.query(`drop schema ${schema} cascade`)
    await pool?.end()
  })
  beforeEach(() => vi.clearAllMocks())

  describe('media-token', () => {
    it('opens the chosen nursery for both connections, and says which one it is', async () => {
      const home = await newFamily('Maya', 'Leo')
      const parent = await addMember(home, 'owner')
      for (const purpose of ['audio', 'video']) {
        const chosen = await token(parent, { purpose, nurseryId: home.rooms[1].id })
        expect(chosen.status).toBe(200)
        expect(chosen.room).toBe(home.rooms[1].roomName)
        expect(chosen.payload.nursery).toEqual({ id: home.rooms[1].id, displayName: 'Leo' })
        expect(chosen.payload.nurseryCount).toBe(2)
      }
    })

    it('gives a client that names no nursery its home one (old iOS builds and web bundles)', async () => {
      const home = await newFamily('Maya', 'Leo')
      const parent = await addMember(home, 'caregiver')
      for (const body of [{}, { purpose: 'audio' }, { purpose: 'video' }]) {
        const result = await token(parent, body)
        expect(result.status).toBe(200)
        expect(result.room).toBe(home.rooms[0].roomName)
      }
    })

    it('refuses another family\'s nursery, whatever the role', async () => {
      const mine = await newFamily('Maya')
      const theirs = await newFamily('Theirs')
      for (const role of ['owner', 'admin', 'caregiver', 'sitter'] as const) {
        const result = await token(await addMember(mine, role), { nurseryId: theirs.rooms[0].id })
        expect(result.status).toBe(404)
        expect(result.payload).toEqual({ error: 'That nursery is not available to this device' })
      }
    })

    it('refuses a nursery outside the member\'s scope, exactly as if it did not exist', async () => {
      const home = await newFamily('Maya', 'Leo')
      const sitter = await addMember(home, 'sitter', [home.rooms[1]])
      const refused = await token(sitter, { nurseryId: home.rooms[0].id })
      const missing = await token(sitter, { nurseryId: randomUUID() })
      expect(refused).toEqual(missing)
      expect(refused.status).toBe(404)
      expect(refused.room).toBeNull()
      const allowed = await token(sitter, { nurseryId: home.rooms[1].id })
      expect(allowed.room).toBe(home.rooms[1].roomName)
      expect(allowed.payload.nurseryCount).toBe(1)
    })

    it('does not fall back to a home nursery the member may no longer watch', async () => {
      const home = await newFamily('Maya', 'Leo')
      const caregiver = await addMember(home, 'caregiver')
      await pool.query('insert into member_nurseries (member_id, monitor_id) values ($1, $2)', [caregiver.memberId, home.rooms[1].id])
      expect((await token(caregiver)).status).toBe(404)
    })

    it('refuses a removed nursery', async () => {
      const home = await newFamily('Maya', 'Leo')
      const parent = await addMember(home, 'owner')
      await pool.query('update monitors set removed_at = now() where id = $1', [home.rooms[1].id])
      expect((await token(parent, { nurseryId: home.rooms[1].id })).status).toBe(410)
    })

    it('never lets a nursery device into another room, even in its own family', async () => {
      const home = await newFamily('Maya', 'Leo')
      expect((await token(home.rooms[0].camera)).room).toBe(home.rooms[0].roomName)
      expect((await token(home.rooms[0].camera, { nurseryId: home.rooms[0].id })).room).toBe(home.rooms[0].roomName)
      expect((await token(home.rooms[0].camera, { nurseryId: home.rooms[1].id })).status).toBe(404)
    })

    describe('when access ends between the check and reading the room', () => {
      /** Runs `change` once, just before the room is read. */
      const during = (change: () => Promise<unknown>) => {
        let done = false
        useQueryForTests(async (text, params) => {
          if (!done && text.includes('n.room_name') && !text.includes('credential_hash')) {
            done = true
            await change()
          }
          return (await pool.query(text, params)).rows
        })
        return () => expect(done).toBe(true)
      }
      afterEach(() => useQueryForTests(async (text, params) => (await pool.query(text, params)).rows, inTransaction))

      it('gives a revoked phone no token for the new room', async () => {
        const home = await newFamily('Maya')
        const [owner, phone] = [await addMember(home, 'owner'), await addMember(home, 'caregiver')]
        const ran = during(() => pool.query('select revoke_device($1, $2)', [owner.deviceId, phone.deviceId]))
        const result = await token(phone)
        ran()
        expect((await one('select room_name from monitors where id = $1', [home.rooms[0].id])).room_name).not.toBe(home.rooms[0].roomName)
        expect(result).toMatchObject({ status: 401, room: null })
      })

      it('gives a replaced iPad no token to publish in the new room', async () => {
        const home = await newFamily('Maya')
        const [room] = home.rooms
        const ran = during(async () => {
          await pool.query('update devices set revoked_at = now() where id = $1', [room.camera.deviceId])
          await pool.query('update monitors set room_name = new_monitor_room_name() where id = $1', [room.id])
          await addDevice(home.householdId, room.id, null)
        })
        const result = await token(room.camera)
        ran()
        expect(result).toMatchObject({ status: 401, room: null })
      })

      it.each([
        ['a removed member', 'update members set removed_at = now() where id = $1'],
        ['a member whose access ran out', "update members set access_expires_at = now() - interval '1 second' where id = $1"],
        ['a deleted family', 'update households set deleted_at = now() where id = (select household_id from members where id = $1)']
      ])('gives %s no token', async (_who, sql) => {
        const phone = await addMember(await newFamily('Maya'), 'sitter')
        const ran = during(() => pool.query(sql, [phone.memberId]))
        const result = await token(phone)
        ran()
        expect(result).toMatchObject({ status: 401, room: null })
      })
    })

    it.each(['', 'nursery', 7, null, {}])('rejects a malformed choice (%j) instead of opening the home nursery', async nurseryId => {
      const parent = await addMember(await newFamily('Maya'), 'owner')
      const result = await token(parent, { nurseryId })
      expect(result.status).toBe(400)
      expect(result.room).toBeNull()
    })
  })

  describe('list', () => {
    it('lists the family\'s rooms in order, with which cameras are on', async () => {
      const home = await newFamily('Maya', 'Leo', 'Guest room')
      const parent = await addMember(home, 'owner')
      liveKit.listParticipants.mockImplementation(async room => {
        if (room === home.rooms[0].roomName) return [{ identity: `${home.rooms[0].camera.deviceId}:video`, attributes: { capture: 'blocked' } }]
        // Only a parent is in this room: its camera is off.
        if (room === home.rooms[1].roomName) return [{ identity: `${parent.deviceId}:audio` }]
        throw new Error('LiveKit is unavailable')
      })
      expect(await list(parent)).toEqual({
        familyName: 'Our family',
        homeNurseryId: home.rooms[0].id,
        canManage: true,
        accessEndsInSeconds: null,
        nurseries: [
          { id: home.rooms[0].id, displayName: 'Maya', online: true, lastSeenAt: expect.any(String), capture: 'blocked' },
          { id: home.rooms[1].id, displayName: 'Leo', online: false, lastSeenAt: null, capture: null },
          { id: home.rooms[2].id, displayName: 'Guest room', online: null, lastSeenAt: null, capture: null }
        ]
      })
    })

    it('remembers when a nursery that is now off was last on', async () => {
      const home = await newFamily('Maya')
      const parent = await addMember(home, 'owner')
      liveKit.listParticipants.mockResolvedValue([{ identity: home.rooms[0].camera.deviceId }])
      await list(parent)
      liveKit.listParticipants.mockResolvedValue([])
      const [maya] = (await list(parent)).nurseries
      expect(maya.online).toBe(false)
      expect(Date.now() - Date.parse(maya.lastSeenAt!)).toBeLessThan(60_000)
    })

    it('shows a scoped member only their rooms, and a nursery device only its own', async () => {
      const home = await newFamily('Maya', 'Leo')
      const phone = await addMember(home, 'sitter', [home.rooms[1]])
      expect((await list(phone)).accessEndsInSeconds).toBeNull()
      await pool.query("update members set access_expires_at = now() + interval '1 hour' where id = $1", [phone.memberId])
      // Less than a second left, on any clock: the database's, which decides, may be behind this one.
      const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 7_200_000)
      expect((await list(phone)).accessEndsInSeconds).toBe(1)
      now.mockRestore()
      const sitter = await list(phone)
      expect(sitter.accessEndsInSeconds).toBeGreaterThan(3590)
      expect(sitter.accessEndsInSeconds).toBeLessThanOrEqual(3600)
      expect(sitter.nurseries.map(room => room.displayName)).toEqual(['Leo'])
      expect(sitter.canManage).toBe(false)
      expect((await list(home.rooms[0].camera)).nurseries.map(room => room.displayName)).toEqual(['Maya'])
    })
  })

  describe('rename', () => {
    it('lets the owner and admins rename a room, and logs it', async () => {
      const home = await newFamily('Nursery', 'Leo')
      for (const role of ['owner', 'admin'] as const) {
        expect((await rename(await addMember(home, role), home.rooms[0].id, `  ${role}   room `)).status).toBe(200)
        expect((await one('select display_name from monitors where id = $1', [home.rooms[0].id])).display_name).toBe(`${role} room`)
      }
      const event = await one('select kind, detail from family_events where household_id = $1 order by id desc limit 1', [home.householdId])
      expect(event).toEqual({ kind: 'nursery_renamed', detail: { nurseryId: home.rooms[0].id, from: 'owner room', to: 'admin room' } })
    })

    it('refuses caregivers, another nursery\'s device, other families and removed rooms', async () => {
      const home = await newFamily('Maya', 'Leo')
      const other = await newFamily('Theirs')
      expect((await rename(await addMember(home, 'caregiver'), home.rooms[0].id, 'X')).status).toBe(403)
      expect((await rename(home.rooms[1].camera, home.rooms[0].id, 'X')).status).toBe(403)
      const owner = await addMember(home, 'owner')
      expect((await rename(owner, other.rooms[0].id, 'X')).status).toBe(404)
      expect((await rename(owner, home.rooms[0].id, '   ')).status).toBe(400)
      await pool.query('update monitors set removed_at = now() where id = $1', [home.rooms[0].id])
      expect((await one('select display_name from monitors where id = $1', [other.rooms[0].id])).display_name).toBe('Theirs')
    })

    it('lets a nursery device rename its own room, tells the live room, and logs it', async () => {
      const home = await newFamily('Maya', 'Leo')
      const { camera, id, roomName } = home.rooms[0]
      expect((await rename(camera, id, 'leo')).status).toBe(409)
      expect(liveKit.updateRoomMetadata).not.toHaveBeenCalled()
      expect((await rename(camera, id, 'Zoe')).status).toBe(200)
      expect(liveKit.updateRoomMetadata).toHaveBeenCalledWith(roomName, JSON.stringify({ displayName: 'Zoe' }))
      const event = await one('select kind, detail from family_events where household_id = $1 order by id desc limit 1', [home.householdId])
      expect(event).toEqual({ kind: 'nursery_renamed', detail: { nurseryId: id, from: 'Maya', to: 'Zoe' } })
    })

    it('lets only one of two nursery devices take a name at the same moment', async () => {
      const home = await newFamily('One', 'Two')
      const holder = await pool.connect()
      try {
        await holder.query('begin')
        await holder.query('select 1 from households where id = $1 for update', [home.householdId])
        const results = Promise.all(home.rooms.map(room => rename(room.camera, room.id, 'Leo')))
        await vi.waitFor(async () => expect((await one(
          "select count(*)::int as waiting from pg_stat_activity where wait_event_type = 'Lock' and datname = current_database() and query like '%households%'")).waiting).toBe(2), 5000)
        await holder.query('commit')
        expect((await results).map(result => result.status).sort()).toEqual([200, 409])
      } finally {
        holder.release()
      }
    })

    it('lets a device name itself only while the default name is untouched', async () => {
      const nameItself = async (room: Room) => (await (await nurseries(
        post(`/nurseries/${room.id}`, { displayName: 'Fox nursery', ifUnnamed: true }, room.camera), context)).json()).nursery.displayName
      expect(await nameItself((await newFamily('Nursery')).rooms[0])).toBe('Fox nursery')
      expect(await nameItself((await newFamily('Leo')).rooms[0])).toBe('Leo')
      // A parent really wanted "Nursery".
      const chosen = await newFamily('Leo')
      await rename(await addMember(chosen, 'owner'), chosen.rooms[0].id, 'Nursery')
      expect(await nameItself(chosen.rooms[0])).toBe('Nursery')
      // This device took over a room, or was added as one, called that.
      for (const kind of ['nursery_replaced', 'nursery_added']) {
        const moved = await newFamily('Nursery')
        await pool.query("insert into family_events (household_id, kind, detail) values ($1, $2, jsonb_build_object('nurseryId', $3::text))", [moved.householdId, kind, moved.rooms[0].id])
        expect(await nameItself(moved.rooms[0])).toBe('Nursery')
      }
    })

    it('keeps names unique within a family, ignoring case, but not across families', async () => {
      const home = await newFamily('Maya', 'Leo')
      const owner = await addMember(home, 'owner')
      await newFamily('Zoe')
      expect((await rename(owner, home.rooms[1].id, 'maya')).status).toBe(409)
      expect((await rename(owner, home.rooms[1].id, 'Zoe')).status).toBe(200)
      // Changing only the case of its own name is fine.
      expect((await rename(owner, home.rooms[0].id, 'MAYA')).status).toBe(200)
    })

    it('lets only one of several simultaneous renames take a name', async () => {
      const home = await newFamily('One', 'Two', 'Three', 'Four')
      const owner = await addMember(home, 'owner')
      // Hold the rooms so that every rename has started before any can finish.
      const holder = await pool.connect()
      try {
        await holder.query('begin')
        await holder.query('select 1 from monitors where household_id = $1 for update', [home.householdId])
        const results = Promise.all(home.rooms.map(room => rename(owner, room.id, 'Leo')))
        await vi.waitFor(async () => expect((await one(
          "select count(*)::int as waiting from pg_stat_activity where wait_event_type = 'Lock' and datname = current_database() and query like '%nursery%'")).waiting).toBe(4), 5000)
        await holder.query('commit')
        expect((await results).map(result => result.status).sort()).toEqual([200, 409, 409, 409])
      } finally {
        holder.release()
      }
      const { rows } = await pool.query("select 1 from monitors where household_id = $1 and lower(display_name) = 'leo'", [home.householdId])
      expect(rows).toHaveLength(1)
    })
  })

  describe('which iPad is this', () => {
    it('asks a device that is on to show its name, for anyone who may watch it', async () => {
      const home = await newFamily('Maya', 'Leo')
      const sitter = await addMember(home, 'sitter', [home.rooms[1]])
      liveKit.listParticipants.mockResolvedValue([{ identity: home.rooms[1].camera.deviceId, attributes: { capture: 'ready' } }])
      expect(await (await identify(sitter, home.rooms[1].id)).json()).toEqual({ shown: true })
      const [room, metadata] = liveKit.updateRoomMetadata.mock.calls[0]
      expect(room).toBe(home.rooms[1].roomName)
      expect(JSON.parse(metadata)).toEqual({ displayName: 'Leo', identify: expect.any(String) })
      expect((await identify(sitter, home.rooms[0].id)).status).toBe(404)
    })

    it('says so when that device is off', async () => {
      const home = await newFamily('Maya')
      liveKit.listParticipants.mockResolvedValue([])
      expect(await (await identify(await addMember(home, 'owner'), home.rooms[0].id)).json()).toEqual({ shown: false, reason: 'off' })
      expect(liveKit.updateRoomMetadata).not.toHaveBeenCalled()
    })

    it('does not call it off when LiveKit gave no answer, or its page is too old to show a name', async () => {
      const home = await newFamily('Maya')
      const owner = await addMember(home, 'owner')
      liveKit.listParticipants.mockRejectedValueOnce(new Error('LiveKit is unavailable'))
      expect(await (await identify(owner, home.rooms[0].id)).json()).toEqual({ shown: false, reason: 'unknown' })
      liveKit.listParticipants.mockResolvedValueOnce([{ identity: home.rooms[0].camera.deviceId }])
      expect(await (await identify(owner, home.rooms[0].id)).json()).toEqual({ shown: false, reason: 'old' })
      // One that has just connected may not have said yet.
      liveKit.listParticipants.mockResolvedValueOnce([{ identity: home.rooms[0].camera.deviceId, joinedAt: BigInt(Math.floor(Date.now() / 1000)) }])
      expect(await (await identify(owner, home.rooms[0].id)).json()).toEqual({ shown: false, reason: 'unknown' })
    })
  })

  it('shows a phone as online whichever of the family\'s rooms it is watching', async () => {
    const home = await newFamily('Maya', 'Leo')
    const parent = await addMember(home, 'owner')
    liveKit.listParticipants.mockImplementation(async room => {
      if (room === home.rooms[1].roomName) return [{ identity: `${parent.deviceId}:audio` }]
      throw new Error('room does not exist')
    })
    const response = await family(new Request('https://riselight.test/family-devices', { headers: auth(home.rooms[0].camera) }), context)
    const { devices } = await response.json() as { devices: { id: string; online: boolean }[] }
    expect(devices).toEqual([expect.objectContaining({ id: parent.deviceId, online: true })])
  })
})
