// Alerts of sound and movement on our server, against a real Postgres (see
// monitorDatabase.test.ts), with stand-ins for LiveKit, the connection service
// and Apple (which has its own tests in applePush.test.ts).
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PushResult, RoomPush } from '../netlify/functions/_lib/applePush'

const updateRoomMetadata = vi.hoisted(() => vi.fn(async (_room: string, _metadata: string): Promise<void> => undefined))
vi.mock('livekit-server-sdk', async original => ({
  ...await original<typeof import('livekit-server-sdk')>(),
  RoomServiceClient: class {
    deleteRoom = async () => undefined
    updateRoomMetadata = updateRoomMetadata
    listRooms = async () => []
    listParticipants = async () => []
  }
}))
const sendToPhones = vi.hoisted(() => vi.fn())
vi.mock('../netlify/functions/_lib/applePush', async original => ({
  ...await original<typeof import('../netlify/functions/_lib/applePush')>(), sendToPhones
}))

import { useQueryForTests, type Query } from '../netlify/functions/_lib/db'
import bootstrap from '../netlify/functions/monitor-bootstrap'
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
const wanted = async (ipad: Device) => (await call(roomNotice, 'GET', ipad)).body
/** The phones Apple was asked to tell, each time. */
const told = () => sendToPhones.mock.calls.map(([, pushes]) => (pushes as RoomPush[]).map(({ address }) => address).sort())
const addresses = (...phones: Device[]) => phones.map(addressOf).sort()
/** The iPads called back through the service. */
const woken = () => service.mock.calls.map(([url]) => new URL(url).pathname).filter(path => path.endsWith('/wake')).map(path => path.split('/')[3])
const forgetCalls = () => { sendToPhones.mockClear(); service.mockClear(); updateRoomMetadata.mockClear() }
const answers = (...outcomes: PushResult[]) => sendToPhones.mockImplementationOnce(async () => outcomes)
const TAKEN = { status: 200, body: { taken: true } }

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
    }) as Query)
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
    expect((await call(settings, 'DELETE', phone)).body).toEqual({ offered: false })
    expect(await wanted(ipad)).toEqual({})
    expect((await call(mediaToken, 'POST', ipad, { reportsTrouble: true })).body).not.toHaveProperty('notices')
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
    expect((await call(mediaToken, 'POST', ipad, { reportsTrouble: true })).body).toMatchObject({ notices: 'sound and movement' })
    expect((await call(mediaToken, 'POST', ipad, {})).body).not.toHaveProperty('notices')
  })

  it('gives the iPad its token when the look-up fails, and doesn’t call that Off', async () => {
    const ipad = await newNursery()
    await (list(ipad.household), phoneWith(ipad, 'sound'))
    useQueryForTests((async (text: string, params?: unknown[]) => {
      if (text.includes('notice_phones')) throw new Error('no such function')
      return (await pool.query(text, params)).rows
    }) as Query)
    const { status, body } = await call(mediaToken, 'POST', ipad, { reportsTrouble: true })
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
    await pool.query('select take_room_notice($1, $2, 6, 15)', [id, ipad.nursery])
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
    answers({ outcome: 'sent' }, { outcome: 'failed' })
    expect((await alert(ipad, 'sound', id)).status).toBe(503)
    const [first] = sendToPhones.mock.calls[0][1] as RoomPush[]
    expect(await alert(ipad, 'sound', id)).toEqual(TAKEN)
    expect(told()[1]).toEqual(addresses(...phones).filter(address => address !== first.address))
  })

  it('sends at most six for a room within any hour, and leaves other rooms alone', async () => {
    const ipad = await newNursery()
    const other = await newNursery()
    list(ipad.household, other.household)
    await phoneWith(ipad, 'sound')
    await phoneWith(other, 'sound')
    // All at once: no two of them may both be the sixth.
    const all = await Promise.all(Array.from({ length: 9 }, () => alert(ipad)))
    expect(all).toEqual(Array(9).fill(TAKEN))
    expect(sendToPhones).toHaveBeenCalledTimes(6)
    expect(await alert(other)).toEqual(TAKEN)
    expect(sendToPhones).toHaveBeenCalledTimes(7)
    await pool.query(`update room_notices set created_at = now() - interval '59 minutes' where monitor_id = $1`, [ipad.nursery])
    await alert(ipad)
    expect(sendToPhones).toHaveBeenCalledTimes(7)
    await pool.query(`update room_notices set created_at = now() - interval '61 minutes'
                       where id = (select id from room_notices where monitor_id = $1 limit 1)`, [ipad.nursery])
    await alert(ipad)
    await alert(ipad)
    expect(sendToPhones).toHaveBeenCalledTimes(8)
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
    ['may watch only another room', async ({ id, ...rest }) => pool.query(
      'insert into member_nurseries (member_id, monitor_id) select member_id, $2 from devices where id = $1', [id, await secondRoom({ id, ...rest })])]
  ])('tells no phone that %s', async (_what, lose) => {
    const ipad = await newNursery()
    list(ipad.household)
    const phone = await phoneWith(ipad, 'sound', { ends: new Date(Date.now() + 3_600_000) }, 'sitter')
    expect(await wanted(ipad)).toEqual({ notices: 'sound' })
    await lose(phone)
    expect(await wanted(ipad)).toEqual({})
    expect(await alert(ipad)).toEqual(TAKEN)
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
      let done = false
      void Promise.all(afterwards).finally(() => { done = true })
      while (!done) {
        if (vi.getTimerCount()) await vi.advanceTimersToNextTimerAsync()
        else await new Promise(resolve => { setImmediate(resolve) })
      }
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

  it('keeps the time of an alert no longer than the daily tidy-up', async () => {
    const ipad = await newNursery()
    list(ipad.household)
    await phoneWith(ipad, 'sound')
    await alert(ipad)
    await alert(ipad)
    await pool.query(`update room_notices set created_at = now() - interval '2 hours' where id = (select id from room_notices where monitor_id = $1 limit 1)`, [ipad.nursery])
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
                  where n.nspname = $1 and p.proname in ('notice_phones', 'take_room_notice', 'save_push_address'))::int as functions`, [schema])).rows[0]
      await client.query('begin')
      await client.query(read('rollback'))
      expect(await made()).toEqual({ tables: 0, functions: 0 })
      await client.query(read('migrations'))
      expect(await made()).toEqual({ tables: 3, functions: 3 })
    } finally {
      await client.query('rollback')
      client.release()
    }
  })
})
