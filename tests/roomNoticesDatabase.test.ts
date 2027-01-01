// Alerts of sound and movement on our server, against a real Postgres (see
// monitorDatabase.test.ts), with stand-ins for LiveKit, the connection service
// and Apple (which has its own tests in applePush.test.ts).
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PushResult, RoomPush } from '../netlify/functions/_lib/applePush'

const updateRoomMetadata = vi.hoisted(() => vi.fn(async (_room: string, _metadata: string): Promise<void> => undefined))
const deleteRoom = vi.hoisted(() => vi.fn(async (_room: string): Promise<void> => undefined))
/** Who is in any room. */
const inside = vi.hoisted(() => vi.fn(async (_room: string): Promise<{ identity: string; metadata: string }[]> => []))
const listRooms = vi.hoisted(() => vi.fn(async (): Promise<{ name: string }[]> => []))
vi.mock('livekit-server-sdk', async original => ({
  ...await original<typeof import('livekit-server-sdk')>(),
  RoomServiceClient: class {
    deleteRoom = deleteRoom
    updateRoomMetadata = updateRoomMetadata
    listRooms = listRooms
    listParticipants = inside
    removeParticipant = async (): Promise<void> => undefined
  }
}))
const sendToPhones = vi.hoisted(() => vi.fn())
vi.mock('../netlify/functions/_lib/applePush', async original => ({
  ...await original<typeof import('../netlify/functions/_lib/applePush')>(), sendToPhones
}))

import { useQueryForTests, type Query } from '../netlify/functions/_lib/db'
import bootstrap from '../netlify/functions/monitor-bootstrap'
import account from '../netlify/functions/account'
import mediaToken from '../netlify/functions/media-token'
import { expireSitters } from '../netlify/functions/expire-sitters'
import devices from '../netlify/functions/family-devices'
import settings from '../netlify/functions/notice-settings'
import roomNotice from '../netlify/functions/room-notice'
import { credentialHash } from '../netlify/functions/_lib/server'
import { migrate } from '../scripts/lib/migrations.mjs'
import { randomSecret } from '../utils/monitorSecurity'

const databaseUrl = process.env.MONITOR_TEST_DATABASE_URL
const schema = `notices_test_${randomUUID().replace(/-/g, '')}`
const newKey = (format: 'pem' | 'der') => generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: format as 'der' })

interface Device { id: string; secret: string; household: string; nursery: string }
type Handler = typeof settings

let pool: pg.Pool
let ip = 0
const queries = vi.fn<(text: string) => void>()
/** The connection service. */
const service = vi.fn<(url: string) => Promise<Response>>()
/** What a function goes on with after its response. */
const afterwards: Promise<unknown>[] = []

const call = async (handler: Handler, method: string, device: Device, body?: unknown, path = '/x') => {
  const response = await handler(new Request(`https://riselight.test${path}`, {
    method, ...(body !== undefined && { body: JSON.stringify(body) }),
    headers: { 'content-type': 'application/json', authorization: `Device ${device.id}.${device.secret}` }
  }), { ip: `10.2.0.${++ip % 250}`, waitUntil: (work: Promise<unknown>) => { afterwards.push(work) } } as never)
  return { status: response.status, body: await response.json() as Record<string, unknown> }
}
const newNursery = async (): Promise<Device> => {
  const response = await bootstrap(new Request('https://riselight.test/monitor-bootstrap', {
    method: 'POST', body: JSON.stringify({ displayName: 'Nursery' }), headers: { 'content-type': 'application/json' }
  }), { ip: `10.3.0.${++ip % 250}` } as never)
  const { credential } = await response.json() as { credential: { deviceId: string; secret: string } }
  const { rows: [row] } = await pool.query('select household_id, monitor_id from devices where id = $1', [credential.deviceId])
  return { id: credential.deviceId, secret: credential.secret, household: row.household_id, nursery: row.monitor_id }
}
const newPhone = async (nursery: Device, role = 'caregiver', { ends = null as Date | null, rooms = [] as string[] } = {}): Promise<Device> => {
  const secret = randomSecret()
  const { rows: [member] } = await pool.query(
    `insert into members (household_id, display_name, access_role, access_expires_at) values ($1, 'Mom', $2, $3) returning id`,
    [nursery.household, role, ends])
  for (const room of rooms) await pool.query('insert into member_nurseries (member_id, monitor_id) values ($1, $2)', [member.id, room])
  const { rows: [device] } = await pool.query(
    `insert into devices (household_id, monitor_id, member_id, display_name, role, kind, credential_hash)
     values ($1, $2, $3, 'Phone', 'viewer', 'member', $4) returning id`, [nursery.household, nursery.nursery, member.id, credentialHash(secret)])
  return { ...nursery, id: device.id, secret }
}
const secondRoom = async (nursery: Device): Promise<string> => (await pool.query(
  `insert into monitors (household_id, room_name, display_name) values ($1, new_monitor_room_name(), 'Second') returning id`, [nursery.household])).rows[0].id
const list = (...households: string[]) => {
  vi.stubEnv('NOTICE_HOUSEHOLDS', households.join(', '))
  vi.stubEnv('CONNECTION_HOUSEHOLDS', households.join(', '))
}
const addressOf = ({ id }: Device) => id.replaceAll('-', '').repeat(2)
const choose = (phone: Device, choice: string, nurseryId = phone.nursery) => call(settings, 'POST', phone, { nurseryId, choice })
const reach = (phone: Device, address = addressOf(phone)) => call(settings, 'POST', phone, { kind: 'apple', address })
/** A phone that chose this and can be reached. */
const phoneWith = async (nursery: Device, choice: string, options?: Parameters<typeof newPhone>[2], role?: string) => {
  const phone = await newPhone(nursery, role, options)
  expect(await choose(phone, choice)).toMatchObject({ status: 200 })
  expect(await reach(phone)).toMatchObject({ status: 200 })
  return phone
}
const alert = (ipad: Device, notice = 'sound', id: string = randomUUID()) => call(roomNotice, 'POST', ipad, { nurseryId: ipad.nursery, id, notice })
const ask = async (ipad: Device) => (await call(roomNotice, 'GET', ipad)).body
/** Without how long it holds, which has its own tests. */
const wanted = async (ipad: Device) => {
  const { noticesAskInMs: _holds, ...answer } = await ask(ipad)
  return answer
}
/** The phones Apple was asked to tell, each time. */
const told = () => sendToPhones.mock.calls.map(([, pushes]) => (pushes as RoomPush[]).map(({ address }) => address).sort())
const addresses = (...phones: Device[]) => phones.map(addressOf).sort()
/** The iPads called back through the service. */
const woken = () => service.mock.calls.map(([url]) => new URL(url).pathname).filter(path => path.endsWith('/wake')).map(path => path.split('/')[3])
const forgetCalls = () => { sendToPhones.mockClear(); service.mockClear(); updateRoomMetadata.mockClear() }
const answers = (...outcomes: PushResult[]) => sendToPhones.mockImplementationOnce(async () => outcomes)
/** Whatever the iPad is told of the choices beside it. */
const TAKEN = { status: 200, body: expect.objectContaining({ taken: true }) }
const IPAD = { identity: 'ipad', metadata: '{"role":"monitor"}' }
/** Skips the waits until what goes on after the responses is done. */
const finish = async () => {
  let done = false
  void Promise.all(afterwards).finally(() => { done = true })
  while (!done) {
    if (vi.getTimerCount()) await vi.advanceTimersToNextTimerAsync()
    else await new Promise(resolve => { setImmediate(resolve) })
  }
}
const left = async (phone: Device) => (await pool.query(
  `select (select count(*) from push_addresses where device_id = $1)::int as addresses, (select count(*) from notice_choices where device_id = $1)::int as choices`, [phone.id])).rows[0]

describe.skipIf(!databaseUrl)('alerts of sound and movement, on our server', () => {
  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: databaseUrl })
    await admin.connect()
    await admin.query(`create schema ${schema}`)
    await admin.query(`set search_path to ${schema}`)
    await migrate(admin)
    await admin.end()
    pool = new pg.Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}`, max: 8 })
  })
  afterAll(async () => {
    useQueryForTests(null)
    await pool?.query(`drop schema ${schema} cascade`)
    await pool?.end()
  })
  beforeEach(() => {
    useQueryForTests((async (text: string, params?: unknown[]) => {
      queries(text)
      return (await pool.query(text, params)).rows
    }) as Query, async statements => {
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
    vi.stubEnv('CREDENTIAL_PEPPER', 'integration-test-pepper-with-enough-entropy')
    vi.stubEnv('LIVEKIT_URL', 'wss://riselight-test.livekit.cloud')
    vi.stubEnv('LIVEKIT_API_KEY', 'test-key')
    vi.stubEnv('LIVEKIT_API_SECRET', 'test-secret-that-is-long-enough-for-hmac')
    vi.stubEnv('CONNECTION_SERVICE_URL', 'https://connection.test')
    vi.stubEnv('CONNECTION_SIGNING_KEY', (newKey('der') as Buffer).toString('base64url'))
    vi.stubEnv('APPLE_PUSH_KEY', String(newKey('pem')))
    vi.stubEnv('APPLE_PUSH_KEY_ID', 'TESTKEY')
    vi.stubGlobal('fetch', (url: string) => service(url))
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    updateRoomMetadata.mockReset().mockResolvedValue(undefined)
    deleteRoom.mockReset().mockResolvedValue(undefined)
    inside.mockReset().mockResolvedValue([IPAD])
    listRooms.mockReset().mockResolvedValue([])
    service.mockReset().mockImplementation(async () => Response.json({ connectedDevice: null, asleep: true }))
    sendToPhones.mockReset().mockImplementation(async (_key, pushes: RoomPush[]) => pushes.map(() => ({ outcome: 'sent' })))
    queries.mockReset()
    afterwards.length = 0
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('offers nothing to a family that isn’t listed, and never touches its tables', async () => {
    const ipad = await newNursery()
    const phone = await newPhone(ipad, 'owner')
    const other = await newPhone(ipad)
    list(randomUUID())
    queries.mockClear()
    expect(await call(settings, 'GET', phone)).toEqual({ status: 200, body: { offered: false } })
    expect((await choose(phone, 'sound')).body).toEqual({ offered: false })
    expect((await reach(phone)).body).toEqual({ offered: false })
    expect(await ask(ipad)).toEqual({})
    expect((await call(mediaToken, 'POST', ipad, { followsChoices: true })).body).not.toHaveProperty('noticesAskInMs')
    expect((await call(devices, 'DELETE', phone, undefined, `/family-devices/${other.id}`)).status).toBe(200)
    expect(await alert(ipad)).toEqual(TAKEN)
    expect(queries.mock.calls.filter(([text]) => /notice|push_address/.test(text.replace(/room-notice|rate_limit\w*/g, '')))).toEqual([])
    expect(sendToPhones).not.toHaveBeenCalled()
  })

  it('offers nothing while Apple’s key is missing', async () => {
    const ipad = await newNursery()
    const phone = await newPhone(ipad)
    list(ipad.household)
    vi.stubEnv('APPLE_PUSH_KEY', '')
    expect((await call(settings, 'GET', phone)).body).toEqual({ offered: false })
  })

  it('keeps one choice for each room on each phone, and Off is the start', async () => {
    const ipad = await newNursery()
    const second = await secondRoom(ipad)
    const phone = await newPhone(ipad)
    const other = await newPhone(ipad)
    list(ipad.household)
    const rooms = async (device: Device) => (await call(settings, 'GET', device)).body
    expect(await rooms(phone)).toEqual({ offered: true, reachable: false, rooms: [{ id: ipad.nursery, choice: 'off' }, { id: second, choice: 'off' }] })
    await choose(phone, 'sound')
    await choose(phone, 'sound and movement')
    await reach(phone)
    expect(await rooms(phone)).toEqual({ offered: true, reachable: true, rooms: [{ id: ipad.nursery, choice: 'sound and movement' }, { id: second, choice: 'off' }] })
    expect(await rooms(other)).toMatchObject({ reachable: false, rooms: [{ choice: 'off' }, { choice: 'off' }] })
    await choose(phone, 'off')
    expect(await rooms(phone)).toMatchObject({ rooms: [{ choice: 'off' }, { choice: 'off' }] })
  })

  it('refuses what makes no sense, other rooms, and the wrong kind of device', async () => {
    const ipad = await newNursery()
    const second = await secondRoom(ipad)
    const phone = await newPhone(ipad, 'sitter', { rooms: [ipad.nursery] })
    const stranger = await newNursery()
    list(ipad.household)
    expect((await choose(phone, 'everything')).status).toBe(400)
    expect((await choose(phone, 'sound', second)).status).toBe(404)
    expect((await choose(phone, 'sound', stranger.nursery)).status).toBe(404)
    expect((await reach(phone, '../other')).status).toBe(400)
    expect((await call(settings, 'POST', phone, { kind: 'web', address: addressOf(phone) })).status).toBe(400)
    expect((await call(settings, 'GET', ipad)).status).toBe(403)
    expect((await alert(phone)).status).toBe(403)
    expect((await alert(ipad, 'crying')).status).toBe(400)
    expect((await alert(ipad, 'sound', 'mine')).status).toBe(400)
    expect((await alert({ ...ipad, nursery: second })).status).toBe(404)
    expect((await alert({ ...ipad, secret: randomSecret() })).status).toBe(401)
    expect(sendToPhones).not.toHaveBeenCalled()
  })

  it('has the iPad listen only for what phones chose that can be told', async () => {
    const ipad = await newNursery()
    const phone = await newPhone(ipad)
    list(ipad.household)
    await choose(phone, 'sound')
    expect(await wanted(ipad)).toEqual({})
    await reach(phone)
    expect(await wanted(ipad)).toEqual({ notices: 'sound' })
    await phoneWith(ipad, 'sound and movement')
    expect(await wanted(ipad)).toEqual({ notices: 'sound and movement' })
    expect((await call(mediaToken, 'POST', ipad, { followsChoices: true })).body).toMatchObject({ notices: 'sound and movement' })
    expect((await call(mediaToken, 'POST', ipad, {})).body).not.toHaveProperty('notices')
  })

  it('gives the iPad its token when the look-up fails, and doesn’t call that Off', async () => {
    const ipad = await newNursery()
    await (list(ipad.household), phoneWith(ipad, 'sound'))
    useQueryForTests((async (text: string, params?: unknown[]) => {
      if (text.includes('notice_phones')) throw new Error('no such function')
      return (await pool.query(text, params)).rows
    }) as Query)
    const { status, body } = await call(mediaToken, 'POST', ipad, { followsChoices: true })
    expect(status).toBe(200)
    expect(body).toMatchObject({ token: expect.any(String), noticesUnknown: true })
    expect(body).not.toHaveProperty('notices')
  })

  it('tells of sound everybody who chose it, and of movement only who chose that too', async () => {
    const ipad = await newNursery()
    list(ipad.household)
    const mom = await phoneWith(ipad, 'sound')
    const dad = await phoneWith(ipad, 'sound and movement')
    await reach(await newPhone(ipad))
    expect(await alert(ipad)).toEqual(TAKEN)
    expect(await alert(ipad, 'motion')).toEqual(TAKEN)
    expect(told()).toEqual([addresses(mom, dad), addresses(dad)])
    expect(sendToPhones.mock.calls[1][1]).toEqual([{ address: addressOf(dad), nurseryId: ipad.nursery, room: 'Nursery', notice: 'motion' }])
  })

  it('drops repeats, also two at the same moment', async () => {
    const ipad = await newNursery()
    list(ipad.household)
    await phoneWith(ipad, 'sound')
    const id = randomUUID()
    const both = await Promise.all([alert(ipad, 'sound', id), alert(ipad, 'sound', id)])
    // The second is done already, or is told to come again.
    expect(both.every(({ status }) => status === 200 || status === 503)).toBe(true)
    expect(await alert(ipad, 'sound', id)).toEqual(TAKEN)
    expect(sendToPhones).toHaveBeenCalledTimes(1)
  })

  it('has an alert that is being sent come again, and takes it over if that request died', async () => {
    const ipad = await newNursery()
    list(ipad.household)
    await phoneWith(ipad, 'sound')
    const id = randomUUID()
    await pool.query(`select take_room_notice($1, $2, 'sound', 6, 15)`, [id, ipad.nursery])
    expect((await alert(ipad, 'sound', id)).status).toBe(503)
    expect(sendToPhones).not.toHaveBeenCalled()
    await pool.query(`update room_notices set sending_until = now() - interval '1 second' where id = $1`, [id])
    expect(await alert(ipad, 'sound', id)).toEqual(TAKEN)
    expect(sendToPhones).toHaveBeenCalledTimes(1)
  })

  it('tries again only for the phone that couldn’t be told', async () => {
    const ipad = await newNursery()
    list(ipad.household)
    const phones = [await phoneWith(ipad, 'sound'), await phoneWith(ipad, 'sound')]
    const id = randomUUID()
    answers({ outcome: 'failed' }, { outcome: 'failed' })
    expect((await alert(ipad, 'sound', id)).body).not.toHaveProperty('reason')
    sendToPhones.mockClear()
    answers({ outcome: 'sent' }, { outcome: 'failed' })
    expect(await alert(ipad, 'sound', id)).toMatchObject({ status: 503, body: { reason: 'some_told' } })
    const [first] = sendToPhones.mock.calls[0][1] as RoomPush[]
    const other = addresses(...phones).filter(address => address !== first.address)
    answers({ outcome: 'failed' })
    expect(await alert(ipad, 'sound', id)).toMatchObject({ status: 503, body: { reason: 'some_told' } })
    expect(await alert(ipad, 'sound', id)).toEqual(TAKEN)
    expect(told().slice(1)).toEqual([other, other])
  })

  it('sends at most 20 sounds for a room within any hour, says so, and leaves other rooms and motion alone', async () => {
    const ipad = await newNursery()
    const other = await newNursery()
    list(ipad.household, other.household)
    await phoneWith(ipad, 'sound and movement')
    await phoneWith(other, 'sound')
    const FULL = { status: 200, body: { taken: false, notices: 'sound and movement', noticesAskInMs: 86_400_000 } }
    // All at once: no two of them may both be the last.
    const all = await Promise.all(Array.from({ length: 23 }, () => alert(ipad)))
    expect(all.filter(({ body }) => body.taken)).toHaveLength(20)
    expect(all.filter(({ body }) => !body.taken)).toEqual(Array(3).fill(FULL))
    expect(sendToPhones).toHaveBeenCalledTimes(20)
    for (let one = 0; one < 6; one++) expect(await alert(ipad, 'motion')).toEqual(TAKEN)
    expect(await alert(ipad, 'motion')).toEqual(FULL)
    expect(await alert(other)).toEqual(TAKEN)
    expect(sendToPhones).toHaveBeenCalledTimes(27)
    await pool.query(`update room_notices set created_at = now() - interval '59 minutes' where monitor_id = $1`, [ipad.nursery])
    expect(await alert(ipad)).toEqual(FULL)
    await pool.query(`update room_notices set created_at = now() - interval '61 minutes'
                       where id = (select id from room_notices where monitor_id = $1 and notice = 'sound' limit 1)`, [ipad.nursery])
    expect(await alert(ipad)).toEqual(TAKEN)
    expect(await alert(ipad)).toEqual(FULL)
    expect(sendToPhones).toHaveBeenCalledTimes(28)
  })

  it('goes by the list and the choices of this moment: nothing is sent, and the iPad is called back', async () => {
    const ipad = await newNursery()
    list(ipad.household)
    const phone = await phoneWith(ipad, 'sound and movement')
    await pool.query(`update notice_choices set choice = 'sound' where device_id = $1`, [phone.id])
    forgetCalls()
    expect(await alert(ipad, 'motion')).toEqual(TAKEN)
    expect(woken()).toEqual([ipad.nursery])
    vi.stubEnv('NOTICE_HOUSEHOLDS', '')
    expect(await alert(ipad)).toEqual(TAKEN)
    expect(woken()).toEqual([ipad.nursery, ipad.nursery])
    expect(sendToPhones).not.toHaveBeenCalled()
  })

  it.each<[string, (phone: Device) => Promise<unknown>]>([
    ['was unlinked', ({ id }) => pool.query('update devices set revoked_at = now() where id = $1', [id])],
    ['belongs to somebody removed', ({ id }) => pool.query('update members set removed_at = now() where id = (select member_id from devices where id = $1)', [id])],
    ['may watch no longer', ({ id }) => pool.query(`update members set access_expires_at = now() - interval '1 second' where id = (select member_id from devices where id = $1)`, [id])],
    ['belongs to a family that was deleted', ({ household }) => pool.query('update households set deleted_at = now() where id = $1', [household])],
    ['may watch only another room', async ({ id, ...rest }) => pool.query(
      'insert into member_nurseries (member_id, monitor_id) select member_id, $2 from devices where id = $1', [id, await secondRoom({ id, ...rest })])]
  ])('tells no phone that %s', async (what, lose) => {
    const ipad = await newNursery()
    list(ipad.household)
    const phone = await phoneWith(ipad, 'sound', { ends: new Date(Date.now() + 3_600_000) }, 'sitter')
    expect(await wanted(ipad)).toMatchObject({ notices: 'sound' })
    await lose(phone)
    expect((await pool.query('select * from notice_phones($1)', [ipad.nursery])).rows).toEqual([])
    const gone = what.includes('deleted')
    expect(await wanted(ipad)).toEqual(gone ? { error: expect.any(String) } : {})
    expect((await alert(ipad)).status).toBe(gone ? 401 : 200)
    expect(sendToPhones).not.toHaveBeenCalled()
  })

  describe('the microphone goes off when nobody wants it any more', () => {
    const rooms = () => updateRoomMetadata.mock.calls.map(([, metadata]) => JSON.parse(metadata) as object)

    it('tells the iPad of every choice, in its room and through the service, also for Off again', async () => {
      const ipad = await newNursery()
      list(ipad.household)
      const mom = await phoneWith(ipad, 'sound')
      const dad = await phoneWith(ipad, 'sound')
      for (const [phone, left] of [[mom, { notices: 'sound' }], [dad, {}], [dad, {}]] as const) {
        forgetCalls()
        await choose(phone, 'off')
        expect(woken()).toEqual([ipad.nursery])
        expect(rooms()).toEqual([{ displayName: 'Nursery', notices: expect.any(String) }])
        expect(await wanted(ipad)).toEqual(left)
      }
    })

    it('goes on after the response until both calls got through', async () => {
      const ipad = await newNursery()
      list(ipad.household)
      const phone = await phoneWith(ipad, 'sound')
      forgetCalls()
      vi.useFakeTimers({ toFake: ['setTimeout'] })
      service.mockRejectedValueOnce(new Error('unreachable')).mockRejectedValueOnce(new Error('unreachable'))
      updateRoomMetadata.mockRejectedValueOnce(new Error('unreachable'))
      expect((await choose(phone, 'off')).status).toBe(200)
      expect(afterwards).toHaveLength(2)
      await finish()
      expect(woken()).toHaveLength(3)
      expect(rooms()).toHaveLength(2)
    })

    it('tells every iPad of the family when a phone is unlinked or an access ends', async () => {
      const ipad = await newNursery()
      const second = await secondRoom(ipad)
      list(ipad.household)
      const owner = await newPhone(ipad, 'owner')
      const phone = await phoneWith(ipad, 'sound')
      forgetCalls()
      expect((await call(devices, 'DELETE', owner, undefined, `/family-devices/${phone.id}`)).status).toBe(200)
      expect(woken().sort()).toEqual([ipad.nursery, second].sort())
      expect(await wanted(ipad)).toEqual({})

      await phoneWith(ipad, 'sound', { ends: new Date(Date.now() + 3_600_000) }, 'sitter')
      await pool.query(`update members set access_expires_at = now() - interval '1 second' where access_role = 'sitter' and household_id = $1`, [ipad.household])
      forgetCalls()
      await expireSitters(new Date('2026-06-01T09:00:00Z'))
      expect(woken().sort()).toEqual([ipad.nursery, second].sort())
    })

    it('forgets a phone that leaves its family', async () => {
      const ipad = await newNursery()
      list(ipad.household)
      const phone = await phoneWith(ipad, 'sound')
      forgetCalls()
      expect((await call(settings, 'DELETE', phone)).body).toEqual({ forgotten: true })
      expect(woken()).toEqual([ipad.nursery])
      expect((await call(settings, 'GET', phone)).body).toMatchObject({ reachable: false, rooms: [{ choice: 'off' }] })
    })

    it('asks nobody again when a phone only gives the address it had', async () => {
      const ipad = await newNursery()
      list(ipad.household)
      const phone = await phoneWith(ipad, 'sound')
      forgetCalls()
      await reach(phone)
      await reach(phone, 'b'.repeat(64))
      expect(woken()).toEqual([])
      await alert(ipad)
      expect(told()).toEqual([['b'.repeat(64)]])
    })

    it('tells a phone that was linked again once, and its old family’s iPad to stop', async () => {
      const before = await newNursery()
      const ipad = await newNursery()
      list(before.household, ipad.household)
      const old = await phoneWith(before, 'sound')
      const phone = await newPhone(ipad)
      await choose(phone, 'sound')
      forgetCalls()
      await reach(phone, addressOf(old))
      expect(woken().sort()).toEqual([before.nursery, ipad.nursery].sort())
      expect(await wanted(before)).toEqual({})
      expect(await wanted(ipad)).toEqual({ notices: 'sound' })
    })
  })

  it('forgets an address Apple calls gone, unless the phone gave it to us again since', async () => {
    const ipad = await newNursery()
    list(ipad.household)
    const phone = await phoneWith(ipad, 'sound')
    forgetCalls()
    answers({ outcome: 'gone', since: Date.now() - 60_000 })
    expect(await alert(ipad)).toEqual(TAKEN)
    expect(await wanted(ipad)).toEqual({ notices: 'sound' })
    answers({ outcome: 'gone', since: null })
    expect(await alert(ipad)).toEqual(TAKEN)
    expect(await wanted(ipad)).toEqual({})
    expect(woken()).toContain(ipad.nursery)
    expect((await call(settings, 'GET', phone)).body).toMatchObject({ reachable: false, rooms: [{ choice: 'sound' }] })
  })

  it('says how soon to ask again: when the first babysitter’s time ends', async () => {
    const ipad = await newNursery()
    list(ipad.household)
    await phoneWith(ipad, 'sound')
    expect(await ask(ipad)).toEqual({ notices: 'sound', noticesAskInMs: 86_400_000 })
    const ends = (minutes: number) => ({ ends: new Date(Date.now() + minutes * 60_000) })
    await phoneWith(ipad, 'sound', ends(90), 'sitter')
    await phoneWith(ipad, 'sound and movement', ends(30), 'sitter')
    for (const answer of [await ask(ipad), (await alert(ipad)).body, (await call(mediaToken, 'POST', ipad, { followsChoices: true })).body]) {
      expect(answer.notices).toBe('sound and movement')
      expect(answer.noticesAskInMs).toBeGreaterThan(29 * 60_000)
      expect(answer.noticesAskInMs).toBeLessThanOrEqual(30 * 60_000)
    }
  })

  it('has nothing left to listen for once that time has passed', async () => {
    const ipad = await newNursery()
    list(ipad.household)
    await phoneWith(ipad, 'sound', { ends: new Date(Date.now() + 400) }, 'sitter')
    const { noticesAskInMs } = await ask(ipad) as { noticesAskInMs: number }
    expect(noticesAskInMs).toBeGreaterThan(0)
    await new Promise(resolve => setTimeout(resolve, noticesAskInMs))
    expect(await wanted(ipad)).toEqual({})
  })

  it('tells an iPad with every alert what is wanted now', async () => {
    const ipad = await newNursery()
    list(ipad.household)
    const phone = await phoneWith(ipad, 'sound')
    expect((await alert(ipad)).body).toEqual({ taken: true, notices: 'sound', noticesAskInMs: 86_400_000 })
    await choose(phone, 'off')
    expect((await alert(ipad)).body).toEqual({ taken: true, noticesAskInMs: 86_400_000 })
  })

  it('counts movement apart from sound', async () => {
    const ipad = await newNursery()
    list(ipad.household)
    await phoneWith(ipad, 'sound and movement')
    for (let index = 0; index < 7; index++) await alert(ipad, 'motion')
    expect(sendToPhones).toHaveBeenCalledTimes(6)
    for (let index = 0; index < 21; index++) await alert(ipad)
    expect(sendToPhones).toHaveBeenCalledTimes(26)
  })

  it('doesn’t count alerts that reached nobody, nor lets one in late beyond the 20', async () => {
    const ipad = await newNursery()
    list(ipad.household)
    await phoneWith(ipad, 'sound')
    const id = randomUUID()
    sendToPhones.mockImplementation(async (_key, pushes: RoomPush[]) => pushes.map(() => ({ outcome: 'failed' })))
    for (let index = 0; index < 21; index++) expect((await alert(ipad, 'sound', index ? undefined : id)).status).toBe(503)
    sendToPhones.mockReset().mockImplementation(async (_key, pushes: RoomPush[]) => pushes.map(() => ({ outcome: 'sent' })))
    for (let index = 0; index < 20; index++) await alert(ipad)
    expect(sendToPhones).toHaveBeenCalledTimes(20)
    expect(await alert(ipad, 'sound', id)).toMatchObject({ status: 200, body: { taken: false } })
    expect(sendToPhones).toHaveBeenCalledTimes(20)
  })

  it('tells nobody twice when it couldn’t be saved who was told, and saves it after the response', async () => {
    const ipad = await newNursery()
    list(ipad.household)
    await phoneWith(ipad, 'sound')
    await phoneWith(ipad, 'sound')
    let failures = 1
    useQueryForTests((async (text: string, params?: unknown[]) => {
      if (text.includes('update room_notices') && failures-- > 0) throw new Error('no connection')
      return (await pool.query(text, params)).rows
    }) as Query)
    vi.useFakeTimers({ toFake: ['setTimeout'] })
    answers({ outcome: 'sent' }, { outcome: 'failed' })
    const id = randomUUID()
    expect(await alert(ipad, 'sound', id)).toEqual(TAKEN)
    await finish()
    const { rows: [row] } = await pool.query('select cardinality(told_device_ids) as told, sending_until from room_notices where id = $1', [id])
    expect(row).toEqual({ told: 1, sending_until: null })
  })

  it('takes the same address from several devices at once, and keeps it for one', async () => {
    const ipad = await newNursery()
    list(ipad.household)
    const phones = await Promise.all(Array.from({ length: 6 }, () => newPhone(ipad)))
    for (let round = 0; round < 10; round++) {
      const address = randomUUID().replaceAll('-', '').repeat(2)
      const all = await Promise.all(phones.map(phone => reach(phone, address)))
      expect(all.map(({ status }) => status)).toEqual(Array(6).fill(200))
      expect((await pool.query('select 1 from push_addresses where address = $1', [address])).rowCount).toBe(1)
    }
  })

  describe('forgets where a phone is reached and what it chose', () => {
    const NOTHING = { addresses: 0, choices: 0 }

    it.each<[string, (phone: Device) => Promise<unknown>]>([
      ['is unlinked', ({ id }) => pool.query('update devices set revoked_at = now() where id = $1', [id])],
      ['belongs to somebody who is removed', ({ id }) => pool.query('update members set removed_at = now() where id = (select member_id from devices where id = $1)', [id])]
    ])('at once when it %s', async (_what, lose) => {
      const ipad = await newNursery()
      list(ipad.household)
      const phone = await phoneWith(ipad, 'sound')
      const other = await phoneWith(ipad, 'sound')
      await lose(phone)
      expect(await left(phone)).toEqual(NOTHING)
      expect(await left(other)).toEqual({ addresses: 1, choices: 1 })
    })

    it.each<[string, (phone: Device) => Promise<unknown>]>([
      ['a babysitter’s time is over', ({ id }) => pool.query(`update members set access_expires_at = now() - interval '1 second' where id = (select member_id from devices where id = $1)`, [id])],
      ['the last room it may watch is removed', ({ nursery }) => pool.query('update monitors set removed_at = now() where id = $1', [nursery])],
      ['its family is deleted', ({ household }) => pool.query('update households set deleted_at = now() where id = $1', [household])]
    ])('with the daily tidy-up when %s, also while no family is listed', async (_what, lose) => {
      const ipad = await newNursery()
      const second = await secondRoom(ipad)
      const other = await newNursery()
      list(ipad.household, other.household)
      const phone = await phoneWith(ipad, 'sound', { ends: new Date(Date.now() + 3_600_000), rooms: [ipad.nursery] }, 'sitter')
      const keeps = await phoneWith(other, 'sound')
      expect(second).not.toBe(ipad.nursery)
      await lose(phone)
      vi.stubEnv('NOTICE_HOUSEHOLDS', '')
      await expireSitters(new Date('2026-06-01T09:00:00Z'))
      expect(await left(phone)).toEqual(NOTHING)
      expect(await left(keeps)).toEqual({ addresses: 1, choices: 1 })
    })

    it('when the phone asks, also once its family isn’t listed any more', async () => {
      const ipad = await newNursery()
      list(ipad.household)
      const phone = await phoneWith(ipad, 'sound')
      vi.stubEnv('NOTICE_HOUSEHOLDS', '')
      expect((await call(settings, 'DELETE', phone)).body).toEqual({ forgotten: true })
      expect(await left(phone)).toEqual(NOTHING)
    })
  })

  it('doesn’t take a room without the iPad for told, and closes its old room again', async () => {
    const ipad = await newNursery()
    list(ipad.household)
    const owner = await newPhone(ipad, 'owner')
    const phone = await phoneWith(ipad, 'sound')
    forgetCalls()
    vi.useFakeTimers({ toFake: ['setTimeout'] })
    // Closing fails in both tries, then works. Only after that the iPad is in the new one, where a phone waits.
    deleteRoom.mockRejectedValueOnce(new Error('unreachable')).mockRejectedValueOnce(new Error('unreachable'))
    const quiet = vi.spyOn(console, 'info').mockImplementation(() => undefined)
    inside.mockResolvedValueOnce([{ identity: 'phone', metadata: '{"role":"owner"}' }])
    expect((await call(devices, 'DELETE', owner, undefined, `/family-devices/${phone.id}`)).body).toEqual({ revoked: true, disconnected: false })
    expect(updateRoomMetadata).toHaveBeenCalledTimes(1)
    expect(deleteRoom).toHaveBeenCalledTimes(2)
    await finish()
    expect(updateRoomMetadata).toHaveBeenCalledTimes(2)
    expect(deleteRoom).toHaveBeenCalledTimes(3)
    expect(quiet).toHaveBeenCalledTimes(1)
    expect(vi.mocked(console.error).mock.calls.flat().join()).not.toContain('Room notices')
  })

  it('never keeps anybody’s access from ending, even if forgetting fails', async () => {
    const ipad = await newNursery()
    list(ipad.household)
    const owner = await newPhone(ipad, 'owner')
    const phone = await phoneWith(ipad, 'sound')
    const sitter = await phoneWith(ipad, 'sound', { ends: new Date(Date.now() + 3_600_000) }, 'sitter')
    const { rows: [{ body }] } = await pool.query(`select pg_get_functiondef('forget_phones(uuid[])'::regprocedure) as body`)
    await pool.query(`create or replace function forget_phones(phone_ids uuid[]) returns setof uuid language plpgsql as $$ begin raise exception 'broken'; end; $$`)
    try {
      expect((await call(devices, 'DELETE', owner, undefined, `/family-devices/${phone.id}`)).status).toBe(200)
      expect((await call(settings, 'GET', phone)).status).toBe(401)
      await pool.query(`update members set access_expires_at = now() - interval '1 second' where id = (select member_id from devices where id = $1)`, [sitter.id])
      expect(await expireSitters(new Date('2026-06-01T09:00:00Z'))).toMatchObject({ expired: 1 })
    } finally {
      await pool.query(body)
    }
    // The same daily run made up for it.
    for (const gone of [phone, sitter]) expect(await left(gone)).toEqual({ addresses: 0, choices: 0 })
  })

  it('tidies up every day while ending live views still takes its time, and only after access has ended', async () => {
    const ipad = await newNursery()
    list(ipad.household)
    const sitter = await phoneWith(ipad, 'sound', { ends: new Date(Date.now() + 3_600_000) }, 'sitter')
    await pool.query(`update members set access_expires_at = now() - interval '1 second' where id = (select member_id from devices where id = $1)`, [sitter.id])
    await pool.query(`insert into room_notices (id, monitor_id, notice, created_at) values ($1, $2, 'sound', now() - interval '2 hours')`, [randomUUID(), ipad.nursery])
    const old = async () => (await pool.query('select 1 from room_notices where monitor_id = $1', [ipad.nursery])).rows.length
    listRooms.mockResolvedValue([{ name: 'room' }])
    inside.mockResolvedValue([{ identity: `${sitter.id}:video`, metadata: '{}' }])
    let close = (): void => undefined
    deleteRoom.mockImplementation(() => new Promise(resolve => { close = resolve }))
    queries.mockClear()
    const run = expireSitters(new Date('2026-06-01T09:00:00Z'))
    await vi.waitFor(async () => { expect(deleteRoom).toHaveBeenCalled(); expect(await old()).toBe(0) })
    const at = (what: string) => queries.mock.calls.findIndex(([text]) => text.includes(what))
    expect(at('sitter_expired')).toBeGreaterThanOrEqual(0)
    expect(at('forget_old_notices')).toBeGreaterThan(at('sitter_expired'))
    close()
    expect(await run).toEqual({ expired: 1, closed: 1 })
  })

  it('calls back only the iPads of the family whose sitter’s access ended', async () => {
    const [ipad, other] = [await newNursery(), await newNursery()]
    list(ipad.household, other.household)
    await phoneWith(other, 'sound')
    const sitter = await phoneWith(ipad, 'sound', { ends: new Date(Date.now() + 3_600_000) }, 'sitter')
    await pool.query(`update members set access_expires_at = now() - interval '1 second' where id = (select member_id from devices where id = $1)`, [sitter.id])
    forgetCalls()
    expect(await expireSitters(new Date('2026-06-01T09:00:00Z'))).toMatchObject({ expired: 1 })
    expect(woken()).toEqual([ipad.nursery])
  })

  describe('asks the iPads again when access ends with an account', () => {
    /** An account connected on this phone; the event is what a notice of it names. */
    const connected = async (phone: Device): Promise<{ member: string; event: number }> => {
      const { rows: [{ member }] } = await pool.query(
        `with a as (insert into accounts default values returning id), i as (
           insert into account_identities (account_id, provider, subject) select id, 'google', $2 from a)
         update members set account_id = (select id from a) where id = (select member_id from devices where id = $1) returning id as member`, [phone.id, randomUUID()])
      const { rows: [{ id }] } = await pool.query(
        `insert into family_events (household_id, actor_member_id, actor_device_id, kind, subject_member_id, detail)
         values ($1, $2, $3, 'account_connected', $2, '{"provider":"google"}') returning id`, [phone.household, member, phone.id])
      return { member, event: Number(id) }
    }
    const post = (phone: Device, body: unknown) => call(account, 'POST', phone, body)

    it('by signing out a phone', async () => {
      const ipad = await newNursery()
      list(ipad.household)
      const phone = await phoneWith(ipad, 'sound')
      const other = await phoneWith(ipad, 'sound')
      forgetCalls()
      expect(await post(phone, { action: 'sign_out' })).toMatchObject({ status: 200 })
      expect(await left(phone)).toEqual({ addresses: 0, choices: 0 })
      expect(await left(other)).toEqual({ addresses: 1, choices: 1 })
      expect(woken()).toEqual([ipad.nursery])
      forgetCalls()
      await post(other, { action: 'sign_out' })
      expect(woken()).toEqual([ipad.nursery])
      expect(await wanted(ipad)).toEqual({})
    })

    it('by disconnecting the account of somebody without a phone', async () => {
      const ipad = await newNursery()
      list(ipad.household)
      const owner = await newPhone(ipad, 'owner')
      const phone = await newPhone(ipad)
      const { member } = await connected(phone)
      await pool.query('update devices set revoked_at = now() where id = $1', [phone.id])
      forgetCalls()
      expect(await post(owner, { action: 'disconnect', memberId: member })).toMatchObject({ status: 200 })
      expect((await pool.query('select removed_at from members where id = $1', [member])).rows[0].removed_at).not.toBeNull()
      expect(woken()).toEqual([ipad.nursery])
    })

    it('by undoing a connection, whose phones are forgotten', async () => {
      const ipad = await newNursery()
      list(ipad.household)
      const owner = await phoneWith(ipad, 'sound', undefined, 'owner')
      const { member, event } = await connected(owner)
      const stranger = await phoneWith(ipad, 'sound and movement')
      await pool.query('update devices set member_id = $2 where id = $1', [stranger.id, member])
      await pool.query(
        `insert into family_events (household_id, actor_member_id, actor_device_id, kind, subject_member_id, subject_device_id)
         values ($1, $2, $3, 'device_signed_in', $2, $3)`, [ipad.household, member, stranger.id])
      forgetCalls()
      // The iPad's old room stays open for a moment: closing it is tried again, and the iPad told again.
      vi.useFakeTimers({ toFake: ['setTimeout'] })
      vi.spyOn(console, 'info').mockImplementation(() => undefined)
      deleteRoom.mockRejectedValueOnce(new Error('unreachable')).mockRejectedValueOnce(new Error('unreachable'))
      expect(await post(owner, { action: 'undo', connectionId: event })).toMatchObject({ status: 200, body: { done: true, disconnected: false } })
      await finish()
      expect(deleteRoom).toHaveBeenCalledTimes(3)
      expect(await left(stranger)).toEqual({ addresses: 0, choices: 0 })
      expect(await left(owner)).toEqual({ addresses: 1, choices: 1 })
      expect(woken()).toContain(ipad.nursery)
      expect(await wanted(ipad)).toEqual({ notices: 'sound' })
    })
  })

  it('tells the iPad when everybody it listens for will have lost access, and only then', async () => {
    const ipad = await newNursery()
    list(ipad.household)
    await phoneWith(ipad, 'sound', { ends: new Date(Date.now() + 3_600_000) }, 'sitter')
    await phoneWith(ipad, 'sound', { ends: new Date(Date.now() + 7_200_000) }, 'sitter')
    const { body } = await alert(ipad)
    expect(body.noticesAskInMs).toBeLessThanOrEqual(3_600_000)
    expect(body.noticesEndInMs).toBeGreaterThan(7_100_000)
    await phoneWith(ipad, 'sound')
    expect((await alert(ipad)).body).not.toHaveProperty('noticesEndInMs')
  })

  it('unlinks a phone that leaves at the same moment, every time', async () => {
    const ipad = await newNursery()
    list(ipad.household)
    const owner = await newPhone(ipad, 'owner')
    for (let round = 0; round < 25; round++) {
      const phone = await phoneWith(ipad, 'sound')
      const [unlinked, leaving] = await Promise.all([
        call(devices, 'DELETE', owner, undefined, `/family-devices/${phone.id}`), call(settings, 'DELETE', phone)])
      expect(unlinked.status).toBe(200)
      expect([200, 401]).toContain(leaving.status)
      expect(await left(phone)).toEqual({ addresses: 0, choices: 0 })
    }
    expect((await pool.query('select 1 from notice_choices where monitor_id = $1', [ipad.nursery])).rowCount).toBe(0)
  })

  it('ends live views before it tells iPads that an access ended', async () => {
    const ipad = await newNursery()
    list(ipad.household)
    const phone = await phoneWith(ipad, 'sound', { ends: new Date(Date.now() + 3_600_000) }, 'sitter')
    await pool.query(`update members set access_expires_at = now() - interval '1 second' where id = (select member_id from devices where id = $1)`, [phone.id])
    const { rows: [{ room_name: room }] } = await pool.query('select room_name from monitors where id = $1', [ipad.nursery])
    listRooms.mockResolvedValue([{ name: room }])
    inside.mockResolvedValue([IPAD, { identity: phone.id, metadata: '{"role":"viewer"}' }])
    forgetCalls()
    await expireSitters(new Date('2026-06-01T09:00:00Z'))
    expect(deleteRoom.mock.calls).toEqual([[room]])
    expect(deleteRoom.mock.invocationCallOrder[0]).toBeLessThan(updateRoomMetadata.mock.invocationCallOrder[0])
  })

  it('keeps the time of an alert no longer than the daily tidy-up', async () => {
    const ipad = await newNursery()
    list(ipad.household)
    await phoneWith(ipad, 'sound')
    await alert(ipad)
    await alert(ipad)
    await pool.query(`update room_notices set created_at = now() - interval '2 hours' where id = (select id from room_notices where monitor_id = $1 limit 1)`, [ipad.nursery])
    // Also once nobody is listed any more.
    vi.stubEnv('NOTICE_HOUSEHOLDS', '')
    await expireSitters(new Date('2026-06-01T09:00:00Z'))
    expect((await pool.query('select 1 from room_notices where monitor_id = $1', [ipad.nursery])).rowCount).toBe(1)
  })

  it('can be taken back, and applied again', async () => {
    const read = (folder: string) => readFileSync(new URL(`../db/${folder}/0006_room_notices.sql`, import.meta.url), 'utf8')
    const client = await pool.connect()
    try {
      const made = async () => (await client.query(
        `select (select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace
                  where n.nspname = $1 and c.relname in ('push_addresses', 'notice_choices', 'room_notices'))::int as tables,
                (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                  where n.nspname = $1 and p.proname in ('notice_phones', 'take_room_notice', 'save_push_address', 'phone_rooms', 'forget_phones', 'forget_phone_notices', 'forget_old_notices'))::int as functions,
                (select count(*) from pg_trigger where tgname like '%_forget_notices' and tgrelid::regclass::text in ('devices', 'members'))::int as triggers`, [schema])).rows[0]
      await client.query('begin')
      await client.query(read('rollback'))
      expect(await made()).toEqual({ tables: 0, functions: 0, triggers: 0 })
      await client.query(read('migrations'))
      expect(await made()).toEqual({ tables: 3, functions: 7, triggers: 2 })
    } finally {
      await client.query('rollback')
      client.release()
    }
  })
})
