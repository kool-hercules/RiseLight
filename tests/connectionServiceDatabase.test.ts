// Our server's side of the connection service, against a real Postgres (see
// monitorDatabase.test.ts) and a stand-in for the service. The service has its
// own tests in services/connection.
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const liveKit = vi.hoisted(() => ({
  deleteRoom: vi.fn(async (_room: string): Promise<void> => undefined),
  /** Who is in each room, as [identity, role, capture, since]. */
  rooms: new Map<string, [string, string, string?, Date?][]>(),
  updateRoomMetadata: vi.fn(async (_room: string, _metadata: string): Promise<void> => undefined)
}))
vi.mock('livekit-server-sdk', async original => ({
  ...await original<typeof import('livekit-server-sdk')>(),
  RoomServiceClient: class {
    deleteRoom = liveKit.deleteRoom
    updateRoomMetadata = liveKit.updateRoomMetadata
    listRooms = async () => [...liveKit.rooms.keys()].map(name => ({ name }))
    listParticipants = async (room: string) => {
      const inside = liveKit.rooms.get(room)
      // As LiveKit Cloud does once everybody has left.
      if (!inside) throw Object.assign(new Error('requested room does not exist'), { status: 404, code: 'not_found' })
      return inside.map(([identity, role, capture, since]) => ({
        identity, metadata: JSON.stringify({ role }), ...(capture && { attributes: { capture } }), ...(since && { joinedAt: BigInt(since.getTime() / 1000) })
      }))
    }
  }
}))

import { useMarksForTests } from '../netlify/functions/_lib/familyMark'
import { useQueryForTests, type Query } from '../netlify/functions/_lib/db'
import bootstrap from '../netlify/functions/monitor-bootstrap'
import mediaToken from '../netlify/functions/media-token'
import connectionCheck from '../netlify/functions/connection-check'
import connectionTicket from '../netlify/functions/connection-ticket'
import directAccess from '../netlify/functions/direct-access'
import directGrant from '../netlify/functions/direct-grant'
import { expireSitters, runScheduled } from '../netlify/functions/expire-sitters'
import devices from '../netlify/functions/family-devices'
import claims from '../netlify/functions/nursery-claims'
import nurseries from '../netlify/functions/nurseries'
import { credentialHash } from '../netlify/functions/_lib/server'
import { migrate } from '../scripts/lib/migrations.mjs'
import { GRANT_LIFETIME_MS, importPublicKey, readStatement } from '../utils/connectionProtocol'
import { randomSecret } from '../utils/monitorSecurity'
import { transactionsOn } from './helpers/transactionsOn'
import { fakeMarks } from './helpers/fakeMarks'

const databaseUrl = process.env.MONITOR_TEST_DATABASE_URL
// Postgres on a busy CI machine: a test can take longer than the usual 5 seconds.
vi.setConfig({ testTimeout: 20_000 })
const schema = `connection_test_${randomUUID().replace(/-/g, '')}`

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
const { x, y } = publicKey.export({ format: 'jwk' })
const verifyKey = importPublicKey(Buffer.concat([Buffer.from([4]), Buffer.from(x!, 'base64url'), Buffer.from(y!, 'base64url')]).toString('base64url'))
const signingKeyOf = (key: typeof privateKey) => key.export({ type: 'pkcs8', format: 'der' }).toString('base64url')

interface Device { id: string; secret: string; household: string; nursery: string }

let pool: pg.Pool
let ip = 0
const realFetch = globalThis.fetch
const queries = vi.fn<(text: string) => void>()
const service = vi.fn<(url: string, init: RequestInit) => Promise<Response>>()

/** What a function goes on with after its response. */
const afterwards: Promise<unknown>[] = []
/** Only for tests that wait for it: anything still going on would reach the next test. */
let mayGoOn = false
const call = (handler: typeof mediaToken, path: string, body: unknown = {}, device?: Device, method = 'POST') => handler(new Request(`https://riselight.test${path}`, {
  method, ...(method === 'POST' && { body: JSON.stringify(body) }),
  headers: { 'content-type': 'application/json', ...(device && { authorization: `Device ${device.id}.${device.secret}` }) }
}), { ip: `10.1.0.${++ip % 250}`, ...(mayGoOn && { waitUntil: (work: Promise<unknown>) => { afterwards.push(work) } }) } as never)
const askTicket = async (device: Device) => await (await call(connectionTicket, '/connection-ticket', {}, device)).json() as
  { enabled: boolean; url: string; ticket: string; pass: string }

const newNursery = async (): Promise<Device> => {
  const response = await call(bootstrap, '/monitor-bootstrap', { displayName: 'Nursery' })
  const { credential } = await response.json() as { credential: { deviceId: string; secret: string } }
  const { rows: [row] } = await pool.query('select household_id, monitor_id from devices where id = $1', [credential.deviceId])
  return { id: credential.deviceId, secret: credential.secret, household: row.household_id, nursery: row.monitor_id }
}
const newPhone = async (nursery: Device, role = 'owner', { ends = null as Date | null, rooms = [] as string[] } = {}): Promise<Device> => {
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
const switchOn = (...households: string[]) => vi.stubEnv('CONNECTION_HOUSEHOLDS', households.join(', '))
/** And iPads may leave LiveKit. */
const idleOn = (...households: string[]) => {
  switchOn(...households)
  vi.stubEnv('IDLE_HOUSEHOLDS', households.join(', '))
}
/** Direct streaming too. */
const directOn = (...households: string[]) => {
  switchOn(...households)
  vi.stubEnv('DIRECT_HOUSEHOLDS', households.join(', '))
}
const secondRoom = async (nursery: Device): Promise<string> => (await pool.query(
  `insert into monitors (household_id, room_name, display_name) values ($1, new_monitor_room_name(), 'Second') returning id`, [nursery.household])).rows[0].id
const fingerprint = `AB${':0A'.repeat(31)}`
/** Skips the waits until this is done. Faked time stands still during real work, however slow the machine. */
const finish = async (work: Promise<unknown>) => {
  let done = false
  void work.finally(() => { done = true })
  while (!done) {
    if (vi.getTimerCount()) await vi.advanceTimersToNextTimerAsync()
    else await new Promise(resolve => { setImmediate(resolve) })
  }
}
const statementOf = async (init: RequestInit) =>
  (await readStatement(await verifyKey, new Headers(init.headers).get('authorization')!.replace('Bearer ', ''), 'server'))!
/** The calls the service got, as [nursery, action]. */
const told = () => service.mock.calls.map(([url]) => new URL(url).pathname.split('/').slice(3))

describe.skipIf(!databaseUrl)('connection service, from our server', () => {
  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: databaseUrl })
    await admin.connect()
    await admin.query(`create schema ${schema}`)
    await admin.query(`set search_path to ${schema}`)
    await migrate(admin)
    await admin.end()
    pool = new pg.Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}`, max: 8 })
    useQueryForTests((async (text: string, params?: unknown[]) => {
      queries(text)
      return (await pool.query(text, params)).rows
    }) as Query, transactionsOn(pool, queries))
  })

  afterAll(async () => {
    useQueryForTests(null)
    await pool?.query(`drop schema ${schema} cascade`)
    await pool?.end()
  })

  beforeEach(() => {
    vi.stubEnv('CREDENTIAL_PEPPER', 'integration-test-pepper-with-enough-entropy')
    vi.stubEnv('LIVEKIT_URL', 'wss://riselight-test.livekit.cloud')
    vi.stubEnv('LIVEKIT_API_KEY', 'test-key')
    vi.stubEnv('LIVEKIT_API_SECRET', 'test-secret-that-is-long-enough-for-hmac')
    vi.stubEnv('CONNECTION_SERVICE_URL', 'https://connection.test')
    vi.stubEnv('CONNECTION_SIGNING_KEY', signingKeyOf(privateKey))
    vi.stubEnv('CONNECTION_HOUSEHOLDS', '')
    vi.stubEnv('DIRECT_HOUSEHOLDS', '')
    vi.stubEnv('IDLE_HOUSEHOLDS', '')
    vi.stubGlobal('fetch', (url: string, init: RequestInit) => service(url, init))
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    liveKit.deleteRoom.mockReset().mockResolvedValue(undefined)
    liveKit.updateRoomMetadata.mockReset().mockResolvedValue(undefined)
    liveKit.rooms.clear()
    afterwards.length = 0
    mayGoOn = false
    service.mockReset().mockImplementation(async () => Response.json({ connectedDevice: 'ipad', asleep: true }))
  })

  afterEach(() => {
    useMarksForTests(null)
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('is off for everyone until a family is listed, and while either setting is missing', async () => {
    const nursery = await newNursery()
    const phone = await newPhone(nursery)
    const other = await newNursery()
    const expectOff = async () => {
      expect(await askTicket(nursery)).toEqual({ enabled: false })
      expect((await call(mediaToken, '/media-token', {}, phone)).status).toBe(200)
      expect(service).not.toHaveBeenCalled()
    }
    await expectOff()
    switchOn(other.household)
    await expectOff()
    switchOn(nursery.household)
    vi.stubEnv('CONNECTION_SERVICE_URL', '')
    await expectOff()
    vi.stubEnv('CONNECTION_SERVICE_URL', 'https://connection.test')
    vi.stubEnv('CONNECTION_SIGNING_KEY', '')
    await expectOff()
  })

  it('changes nothing about a media token while it is off: same answer, same queries, no call', async () => {
    const nursery = await newNursery()
    const phone = await newPhone(nursery)
    const { rows: [{ room_name: roomName }] } = await pool.query('select room_name from monitors where id = $1', [nursery.nursery])
    const ask = async (device: Device) => {
      queries.mockClear()
      const response = await call(mediaToken, '/media-token', {}, device)
      expect(response.status).toBe(200)
      return { body: await response.json(), queries: queries.mock.calls.length }
    }
    const expected = (role: string) => ({
      // Signed in, the rate limit, the nurseries.
      queries: 3,
      body: {
        token: expect.any(String), wsUrl: 'wss://riselight-test.livekit.cloud', roomName, role, purpose: 'video',
        nursery: { id: nursery.nursery, displayName: expect.any(String) }, nurseryCount: 1
      }
    })
    // Set up for no one, as after hosting it, and not set up at all, as today.
    expect(await ask(phone)).toEqual(expected('owner'))
    for (const name of ['CONNECTION_SERVICE_URL', 'CONNECTION_SIGNING_KEY', 'CONNECTION_HOUSEHOLDS']) vi.stubEnv(name, undefined)
    expect(await ask(phone)).toEqual(expected('owner'))
    expect(await ask(nursery)).toEqual(expected('monitor'))
    expect(service).not.toHaveBeenCalled()
  })

  it("gives an iPad a two-minute ticket for its own nursery, dated before its access was checked", async () => {
    const other = await newNursery()
    const nursery = await newNursery()
    switchOn(other.household, nursery.household.toUpperCase())
    const before = Date.now()
    let checkedAt = 0
    queries.mockImplementationOnce(() => { checkedAt = Date.now() })
    const { enabled, url, ticket } = await askTicket(nursery)
    expect(enabled).toBe(true)
    expect(url).toBe(`wss://connection.test/v1/nurseries/${nursery.nursery}/socket`)
    const statement = await readStatement(await verifyKey, ticket, 'device')
    expect(statement).toEqual({
      aud: 'device', kind: 'nursery', nursery: nursery.nursery, device: nursery.id, at: expect.any(Number), exp: statement!.at + 120_000
    })
    expect(statement!.at).toBeGreaterThanOrEqual(before)
    expect(statement!.at).toBeLessThanOrEqual(checkedAt)
  })

  it('gives removed or unknown iPads a 401', async () => {
    const nursery = await newNursery()
    switchOn(nursery.household)
    expect((await call(connectionTicket, '/connection-ticket')).status).toBe(401)
    expect((await call(connectionTicket, '/connection-ticket', {}, { ...nursery, secret: randomSecret() })).status).toBe(401)
    await pool.query('update devices set revoked_at = now() where id = $1', [nursery.id])
    expect((await call(connectionTicket, '/connection-ticket', {}, nursery)).status).toBe(401)
  })

  it('limits how often one iPad may ask', async () => {
    const nursery = await newNursery()
    switchOn(nursery.household)
    const statuses = []
    for (let index = 0; index < 31; index++) {
      ip = 7
      statuses.push((await call(connectionTicket, '/connection-ticket', {}, nursery)).status)
    }
    expect(statuses.slice(0, 30).every(status => status === 200)).toBe(true)
    expect(statuses[30]).toBe(429)
  })

  it('calls the iPad back when a phone gets a media token, whatever app version asked', async () => {
    const nursery = await newNursery()
    const phone = await newPhone(nursery)
    switchOn(nursery.household)
    expect((await call(mediaToken, '/media-token', {}, phone)).status).toBe(200)
    expect(service).toHaveBeenCalledTimes(1)
    const [url, init] = service.mock.calls[0]
    const path = `/v1/nurseries/${nursery.nursery}/wake`
    expect(url).toBe(`https://connection.test${path}`)
    const bearer = new Headers(init.headers).get('authorization')!.replace('Bearer ', '')
    expect(await readStatement(await verifyKey, bearer, 'server')).toMatchObject({ method: 'POST', path })
  })

  it('does not wake for the iPad itself, nor for a nursery the phone may not watch', async () => {
    const nursery = await newNursery()
    const phone = await newPhone(nursery)
    const other = await newNursery()
    switchOn(nursery.household, other.household)
    expect((await call(mediaToken, '/media-token', {}, nursery)).status).toBe(200)
    expect((await call(mediaToken, '/media-token', { nurseryId: other.nursery }, phone)).status).toBe(404)
    expect(service).not.toHaveBeenCalled()
  })

  // A real server and the real fetch, so only our own time limit can end a call that hangs.
  it.each<[string, (reply: ServerResponse) => unknown, number, number]>([
    ['answers with an error', reply => reply.writeHead(500).end(), 0, 500],
    ['drops the connection', reply => reply.destroy(), 0, 500],
    ['never answers', () => undefined, 1900, 2600],
    ['starts its answer and never finishes', reply => reply.writeHead(200, { 'content-type': 'application/json' }).write('{"connectedDevice":'), 1900, 2600]
  ])('still gives the phone its token when the service %s, after trying twice', async (_, behave, least, most) => {
    const nursery = await newNursery()
    const phone = await newPhone(nursery)
    switchOn(nursery.household)
    let calls = 0
    const server = createServer((_request, reply) => { calls++; behave(reply) }).listen(0, '127.0.0.1')
    try {
      await once(server, 'listening')
      vi.stubEnv('CONNECTION_SERVICE_URL', `http://127.0.0.1:${(server.address() as AddressInfo).port}`)
      vi.stubGlobal('fetch', realFetch)
      const started = performance.now()
      const response = await call(mediaToken, '/media-token', {}, phone)
      const took = performance.now() - started
      expect(took).toBeGreaterThanOrEqual(least)
      expect(took).toBeLessThan(most)
      expect(response.status).toBe(200)
      expect(await response.json()).toHaveProperty('token')
      expect(calls).toBe(2)
    } finally {
      server.closeAllConnections()
      server.close()
    }
  })

  it('still gives the phone its token when the settings are wrong', async () => {
    const nursery = await newNursery()
    const phone = await newPhone(nursery)
    switchOn(nursery.household)
    const { pass } = await askTicket(nursery)
    for (const [name, value] of [['CONNECTION_SERVICE_URL', 'not a url'], ['CONNECTION_SIGNING_KEY', 'not a key']]) {
      vi.stubEnv(name, value)
      expect((await call(mediaToken, '/media-token', {}, phone)).status).toBe(200)
      // "Off", not an error: the iPad knows to stay in LiveKit.
      expect(await askTicket(nursery)).toEqual({ enabled: false })
      expect(await (await call(connectionCheck, '/connection-check', { pass })).json()).toEqual({ reached: false })
    }
    expect(service).not.toHaveBeenCalled()
  })

  describe('when the call to wake the iPad fails', () => {
    beforeEach(() => {
      mayGoOn = true
      vi.useFakeTimers({ toFake: ['setTimeout'] })
    })
    afterEach(() => { vi.useRealTimers() })

    it('goes on after the phone has its token, until it gets through', async () => {
      const nursery = await newNursery()
      const phone = await newPhone(nursery)
      switchOn(nursery.household)
      let failures = 4
      service.mockImplementation(async () => {
        if (failures-- > 0) throw new Error('unreachable')
        return Response.json({ connectedDevice: null, asleep: false })
      })
      expect((await call(mediaToken, '/media-token', {}, phone)).status).toBe(200)
      expect(told()).toHaveLength(2)
      expect(afterwards).toHaveLength(1)
      await finish(afterwards[0])
      expect(told()).toEqual(Array(5).fill([nursery.nursery, 'wake']))
    })

    it('leaves nothing running when it worked, or where the service is off', async () => {
      const nursery = await newNursery()
      const phone = await newPhone(nursery)
      await call(mediaToken, '/media-token', {}, phone)
      switchOn(nursery.household)
      await call(mediaToken, '/media-token', {}, phone)
      expect(afterwards).toEqual([])
    })
  })

  it('gives up on a wake well before Netlify would end the function', async () => {
    const nursery = await newNursery()
    const phone = await newPhone(nursery)
    switchOn(nursery.household)
    service.mockImplementation(async () => { throw new Error('unreachable') })
    mayGoOn = true
    vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] })
    try {
      await call(mediaToken, '/media-token', {}, phone)
      const started = Date.now()
      await finish(afterwards[0])
      expect(Date.now() - started).toBeLessThanOrEqual(50_000)
      expect(told().length).toBeGreaterThan(5)
    } finally {
      vi.useRealTimers()
    }
  })

  describe('phones left waiting in a room without their iPad', () => {
    const roomOf = async (nurseryId: string) => (await pool.query('select room_name from monitors where id = $1', [nurseryId])).rows[0].room_name as string
    const at = new Date(Date.UTC(2026, 11, 22, 20, 5, 10))

    it('have it called again every five minutes, and only then', async () => {
      const nursery = await newNursery()
      const phone = await newPhone(nursery)
      const off = await newNursery()
      const offPhone = await newPhone(off)
      switchOn(nursery.household)
      liveKit.rooms.set(await roomOf(nursery.nursery), [[`${phone.id}:video`, 'owner']])
      liveKit.rooms.set(await roomOf(off.nursery), [[`${offPhone.id}:video`, 'owner']])
      expect(await expireSitters(at)).toEqual({ expired: 0, closed: 0 })
      expect(told()).toEqual([[nursery.nursery, 'wake']])
      service.mockClear()
      liveKit.rooms.get(await roomOf(nursery.nursery))!.push([`${nursery.id}:video`, 'monitor'])
      await expireSitters(at)
      expect(service).not.toHaveBeenCalled()
    })

    it('cost a look at the database every five minutes at first, and every fifteen once they have waited that long', async () => {
      const nursery = await newNursery()
      const phone = await newPhone(nursery)
      const other = await newPhone(nursery, 'caregiver')
      const room = await roomOf(nursery.nursery)
      const start = Date.UTC(2026, 11, 22, 20, 0, 0)
      liveKit.rooms.set(room, [[`${phone.id}:video`, 'owner', undefined, new Date(start)]])
      const asked = async (from: number, to: number) => {
        const minutes: number[] = []
        for (let minute = from; minute < to; minute += 5) {
          queries.mockClear()
          await expireSitters(new Date(start + minute * 60_000 + 10_000))
          if (queries.mock.calls.length) minutes.push(minute)
        }
        return minutes
      }
      expect(await asked(5, 60)).toEqual([5, 10, 15, 30, 45])
      // Somebody else comes to the same room, whose iPad may not have heard the call.
      liveKit.rooms.get(room)!.push([`${other.id}:video`, 'owner', undefined, new Date(start + 66 * 60_000)])
      expect(await asked(70, 120)).toEqual([70, 75, 80, 90, 105])
    })

    it('goes on marking the family when that fails at first, as long as it may run', async () => {
      const marks = fakeMarks()
      const nursery = await newNursery()
      const phone = await newPhone(nursery)
      await pool.query('update devices set revoked_at = now() where id = $1', [phone.id])
      liveKit.rooms.set(await roomOf(nursery.nursery), [[`${phone.id}:video`, 'owner']])
      let working = false
      useMarksForTests({ ...marks, write: async (...given) => { if (!working) throw new Error('unavailable'); await marks.write(...given) } })
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      try {
        const run = expireSitters(at)
        const ended = vi.fn()
        void run.then(ended)
        const turns = async (most: number, until = () => false) => { for (let turn = 0; turn < most && !until(); turn++) await new Promise(resolve => { setImmediate(resolve) }) }
        await turns(Infinity, () => liveKit.deleteRoom.mock.calls.length > 0)
        await turns(100)
        // The room is closed, and everything else done.
        expect(ended).not.toHaveBeenCalled()
        working = true
        await finish(run)
        expect(await run).toEqual({ expired: 0, closed: 1 })
      } finally {
        vi.useRealTimers()
      }
      expect(marks.kept.size).toBe(1)
    })

    it('has the family asked anew when it moves a room', async () => {
      const marks = fakeMarks()
      const nursery = await newNursery()
      const phone = await newPhone(nursery)
      await pool.query('update devices set revoked_at = now() where id = $1', [phone.id])
      liveKit.rooms.set(await roomOf(nursery.nursery), [[`${phone.id}:video`, 'owner']])
      useMarksForTests(marks)
      try {
        expect(await expireSitters(at)).toEqual({ expired: 0, closed: 1 })
      } finally {
        useMarksForTests(null)
      }
      expect(marks.kept.size).toBe(1)
    })

    it('are not kept from losing their access by a service that fails', async () => {
      const nursery = await newNursery()
      const phone = await newPhone(nursery)
      const other = await newPhone(nursery, 'caregiver')
      switchOn(nursery.household)
      await pool.query('update devices set revoked_at = now() where id = $1', [phone.id])
      const room = await roomOf(nursery.nursery)
      liveKit.rooms.set(room, [[`${phone.id}:video`, 'owner'], [`${other.id}:video`, 'owner']])
      service.mockImplementation(async () => { throw new Error('unreachable') })
      expect(await expireSitters(at)).toEqual({ expired: 0, closed: 1 })
      expect(liveKit.deleteRoom).toHaveBeenCalledWith(room)
      expect(told()).toEqual(Array(2).fill([nursery.nursery, 'access-changed']))
    })
  })

  describe('phones, where direct streaming is on', () => {
    const read = async (text: string) => (await readStatement(await verifyKey, text, 'device'))!
    const readGrant = async (text: string) => (await readStatement(await verifyKey, text, 'stream'))!
    const ask = async (device: Device, body: object = {}) => {
      const response = await call(connectionTicket, '/connection-ticket', body, device)
      return { status: response.status, body: await response.json() as Record<string, any> }
    }
    const askGrant = async (device: Device, body: object = {}) => {
      const response = await call(directGrant, '/direct-grant', { fingerprint, ...body }, device)
      return { status: response.status, body: await response.json() as Record<string, any> }
    }
    const askAccess = async (device: Device) => {
      const response = await call(directAccess, '/direct-access', undefined, device, 'GET')
      return { status: response.status, body: await response.json() as { devices: string[] } }
    }

    it('need both switches, and are otherwise told nothing new', async () => {
      const nursery = await newNursery()
      const phone = await newPhone(nursery)
      const expectOff = async () => {
        expect((await ask(phone, { fingerprint })).body).toEqual({ enabled: false })
        expect((await askGrant(phone)).body).toEqual({ enabled: false })
        expect((await askGrant(nursery)).body).toEqual({ enabled: false })
        expect((await askAccess(nursery)).body).toEqual({ devices: [] })
        expect(await (await call(mediaToken, '/media-token', {}, phone)).json()).not.toHaveProperty('direct')
      }
      await expectOff()
      switchOn(nursery.household)
      await expectOff()
      // The iPad's part of 3a alone: nothing about direct streaming.
      expect(Object.keys((await ask(nursery, { fingerprint })).body).sort()).toEqual(['enabled', 'pass', 'ticket', 'url'])
      directOn(nursery.household)
      switchOn()
      await expectOff()
      switchOn(nursery.household)
      expect(await (await call(mediaToken, '/media-token', {}, phone)).json()).toHaveProperty('direct', true)
    })

    it('get a ticket for the room they asked for, and no pass', async () => {
      const nursery = await newNursery()
      const second = await secondRoom(nursery)
      const phone = await newPhone(nursery)
      directOn(nursery.household)
      const { body } = await ask(phone, { nurseryId: second, purpose: 'audio' })
      expect(Object.keys(body).sort()).toEqual(['enabled', 'ticket', 'url'])
      expect(body.url).toBe(`wss://connection.test/v1/nurseries/${second}/socket`)
      const ticket = await read(body.ticket)
      expect(ticket).toEqual({
        aud: 'device', kind: 'member', nursery: second, device: phone.id, purpose: 'audio', at: expect.any(Number), exp: ticket.at + 120_000
      })
      expect(await read((await ask(phone)).body.ticket)).toMatchObject({ nursery: nursery.nursery, purpose: 'video' })
    })

    it('get their grant, and an iPad its list, in the same call and with the same database work', async () => {
      const nursery = await newNursery()
      const phone = await newPhone(nursery)
      directOn(nursery.household)
      queries.mockClear()
      const { body } = await ask(phone, { fingerprint })
      expect(queries).toHaveBeenCalledTimes(3)
      expect(await readGrant(body.grant)).toMatchObject({ kind: 'member', device: phone.id, nursery: nursery.nursery, fingerprint })
      expect(await readStatement(await importPublicKey(body.publicKey), body.grant, 'stream')).not.toBeNull()
      const iPad = (await ask(nursery, { fingerprint })).body
      expect(iPad.devices).toEqual([phone.id])
      expect(await readGrant(iPad.grant)).toMatchObject({ kind: 'nursery', device: nursery.id })
    })

    it("get grants for twelve hours, a sitter's only until their access ends", async () => {
      const nursery = await newNursery()
      const second = await secondRoom(nursery)
      const owner = await newPhone(nursery)
      const ends = new Date(Date.now() + 3_600_000)
      const sitter = await newPhone(nursery, 'sitter', { ends, rooms: [nursery.nursery] })
      directOn(nursery.household)
      const session = randomUUID()
      let checkedAt = 0
      queries.mockImplementationOnce(() => {
        // Long enough to tell whether the date was taken before the access was checked.
        checkedAt = Date.now()
        while (Date.now() < checkedAt + 5);
      })
      const grant = await readGrant((await askGrant(owner, { nurseryId: second, session })).body.grant)
      expect(grant).toEqual({ aud: 'stream', kind: 'member', nursery: second, device: owner.id, session, fingerprint, at: expect.any(Number), exp: grant.at + GRANT_LIFETIME_MS })
      expect(grant.at).toBeLessThanOrEqual(checkedAt)
      expect((await readGrant((await askGrant(sitter)).body.grant)).exp).toBe(ends.getTime())
      expect(await read((await ask(sitter)).body.ticket)).toHaveProperty('until', ends.getTime())
      for (const asking of [ask, askGrant]) expect((await asking(sitter, { nurseryId: second })).status).toBe(404)
      const other = await newNursery()
      for (const asking of [ask, askGrant]) expect((await asking(owner, { nurseryId: other.nursery })).status).toBe(404)
    })

    it('are refused what makes no sense', async () => {
      const nursery = await newNursery()
      const phone = await newPhone(nursery)
      directOn(nursery.household)
      for (const body of [{ nurseryId: 'x' }, { purpose: 'smell' }, { fingerprint: 'x' }, { fingerprint: fingerprint.toLowerCase() }]) {
        expect((await ask(phone, body)).status).toBe(400)
      }
      for (const body of [{ nurseryId: 'x' }, { session: 'x' }, { fingerprint: undefined }, { fingerprint: 7 }]) {
        expect((await askGrant(phone, body)).status).toBe(400)
      }
      expect((await askGrant(nursery, { session: randomUUID() })).status).toBe(400)
    })

    it('are listed to the iPad exactly while they may watch its room', async () => {
      const nursery = await newNursery()
      const second = await secondRoom(nursery)
      const soon = new Date(Date.now() + 3_600_000)
      const owner = await newPhone(nursery)
      const mine = await newPhone(nursery, 'sitter', { ends: soon, rooms: [nursery.nursery] })
      await newPhone(nursery, 'sitter', { ends: soon, rooms: [second] })
      await newPhone(nursery, 'sitter', { ends: new Date(Date.now() - 1000) })
      const revoked = await newPhone(nursery, 'caregiver')
      await pool.query('update devices set revoked_at = now() where id = $1', [revoked.id])
      const removed = await newPhone(nursery, 'caregiver')
      await pool.query('update members set removed_at = now() where id = (select member_id from devices where id = $1)', [removed.id])
      await newPhone(await newNursery())
      directOn(nursery.household)
      const { body } = await askAccess(nursery)
      expect(body.devices.sort()).toEqual([owner.id, mine.id].sort())
      expect((await ask(nursery)).body.devices.sort()).toEqual(body.devices)
      expect((await askAccess(owner)).status).toBe(403)
      for (const gone of [revoked, removed]) for (const asking of [ask, askGrant]) expect((await asking(gone)).status).toBe(401)
    })
  })

  describe('losing access', () => {
    const remove = async (path: string, by: Device) => {
      const response = await call(path.startsWith('/nurseries') ? nurseries : devices, path, undefined, by, 'DELETE')
      return { status: response.status, body: await response.json() as { disconnected: boolean } }
    }
    /** The two devices agree that this iPad joins the phone's family. */
    const claim = async (iPad: Device, phone: Device, as: object) => {
      const { claim: code } = await (await call(claims, '/nursery-claims', {}, iPad)).json() as { claim: string }
      const { requestId } = await (await call(claims, '/nursery-claims/redeem', { claim: code, ...as }, phone)).json() as { requestId: string }
      await call(claims, `/nursery-claims/${requestId}`, { action: 'approve' }, iPad)
      expect(service).not.toHaveBeenCalled()
      return await (await call(claims, `/nursery-claims/${requestId}`, { action: 'approve' }, phone)).json()
    }

    it('is told to every nursery of the family when a phone or a person is removed, dated after it was saved', async () => {
      const nursery = await newNursery()
      const second = await secondRoom(nursery)
      const owner = await newPhone(nursery)
      switchOn(nursery.household)
      for (const by of ['device', 'member']) {
        const phone = await newPhone(nursery, 'caregiver')
        const { rows: [{ member_id }] } = await pool.query('select member_id from devices where id = $1', [phone.id])
        service.mockClear()
        expect((await remove(by === 'device' ? `/family-devices/${phone.id}` : `/family-devices?member=${member_id}`, owner)).body.disconnected).toBe(true)
        expect(told().sort()).toEqual([[nursery.nursery, 'access-changed'], [second, 'access-changed']].sort())
        const bearer = new Headers(service.mock.calls[0][1].headers).get('authorization')!.replace('Bearer ', '')
        const { rows: [{ revoked_at }] } = await pool.query('select revoked_at from devices where id = $1', [phone.id])
        expect((await readStatement(await verifyKey, bearer, 'server'))!.at).toBeGreaterThanOrEqual(revoked_at.getTime())
      }
    })

    it('is told when a nursery is removed', async () => {
      const nursery = await newNursery()
      const second = await secondRoom(nursery)
      const owner = await newPhone(nursery)
      switchOn(nursery.household)
      expect((await remove(`/nurseries/${second}`, owner)).body.disconnected).toBe(true)
      expect(told()).toEqual([[second, 'access-changed']])
    })

    it.each(['the family it joins', 'the family it leaves'])('is told to both nurseries when an iPad replaces another (on for %s)', async where => {
      const nursery = await newNursery()
      const owner = await newPhone(nursery)
      const newer = await newNursery()
      switchOn(where === 'the family it joins' ? nursery.household : newer.household)
      expect(await claim(newer, owner, { replaceNurseryId: nursery.nursery })).toMatchObject({ status: 'approved', disconnected: true })
      expect(told().sort()).toEqual([[nursery.nursery, 'access-changed'], [newer.nursery, 'access-changed']].sort())
    })

    it('is told once when an iPad joins as another nursery', async () => {
      const nursery = await newNursery()
      const owner = await newPhone(nursery)
      const newer = await newNursery()
      switchOn(nursery.household)
      expect(await claim(newer, owner, { displayName: 'Leo' })).toMatchObject({ status: 'approved', disconnected: true })
      expect(told()).toEqual([[newer.nursery, 'access-changed']])
    })

    it('has both families asked anew when an iPad moves from one to the other', async () => {
      const marks = fakeMarks()
      const marked: string[] = []
      const nursery = await newNursery()
      const owner = await newPhone(nursery)
      useMarksForTests({ ...marks, write: async key => { marked.push(key) } })
      try {
        expect(await claim(await newNursery(), owner, { replaceNurseryId: nursery.nursery })).toMatchObject({ status: 'approved' })
      } finally {
        useMarksForTests(null)
      }
      // The iPad says yes, for its own; then the phone, for both.
      expect(marked).toHaveLength(3)
      expect(new Set(marked.slice(1)).size).toBe(2)
    })

    it('says so when the service was not told, and goes on trying with the same date', async () => {
      const nursery = await newNursery()
      const second = await secondRoom(nursery)
      const owner = await newPhone(nursery)
      const phone = await newPhone(nursery, 'caregiver')
      switchOn(nursery.household)
      let working = false
      const dates = new Set<number>()
      service.mockImplementation(async (url, { headers }) => {
        if (!url.includes(second)) return Response.json({})
        dates.add((await readStatement(await verifyKey, new Headers(headers).get('authorization')!.replace('Bearer ', ''), 'server'))!.at)
        return working ? Response.json({}) : new Response(null, { status: 500 })
      })
      mayGoOn = true
      vi.useFakeTimers({ toFake: ['setTimeout'] })
      try {
        expect(await remove(`/family-devices/${phone.id}`, owner)).toEqual({ status: 200, body: { revoked: true, disconnected: false } })
        expect(liveKit.deleteRoom).toHaveBeenCalled()
        expect(afterwards).toHaveLength(1)
        working = true
        await finish(afterwards[0])
        expect(dates.size).toBe(1)
      } finally {
        vi.useRealTimers()
      }
    })

    it('says so when it cannot tell which nurseries, and tells them once it can', async () => {
      const nursery = await newNursery()
      const owner = await newPhone(nursery)
      const phone = await newPhone(nursery, 'caregiver')
      switchOn(nursery.household)
      let failures = 2
      queries.mockImplementation(text => {
        if (text.startsWith('select id from monitors') && failures-- > 0) throw new Error('database')
      })
      mayGoOn = true
      vi.useFakeTimers({ toFake: ['setTimeout'] })
      try {
        expect((await remove(`/family-devices/${phone.id}`, owner)).body).toEqual({ revoked: true, disconnected: false })
        expect(service).not.toHaveBeenCalled()
        await finish(afterwards[0])
        expect(told()).toEqual([[nursery.nursery, 'access-changed']])
      } finally {
        vi.useRealTimers()
        queries.mockReset()
      }
    })

    it("never fails a nursery's approval, whichever family the service is on for", async () => {
      const nursery = await newNursery()
      const owner = await newPhone(nursery)
      const newer = await newNursery()
      switchOn((await newNursery()).household)
      queries.mockImplementation(text => { if (text.startsWith('select household_id, monitor_id, replaces')) throw new Error('database') })
      try {
        expect(await claim(newer, owner, { displayName: 'Leo' })).toMatchObject({ status: 'approved', disconnected: false })
      } finally {
        queries.mockReset()
      }
    })

    describe('is made up for every hour', () => {
      const hour = new Date(Date.UTC(2026, 11, 22, 20, 0, 10))
      const lists = async () => Object.fromEntries(await Promise.all(service.mock.calls.map(async ([url, init]) => {
        expect(url).toMatch(/\/access$/)
        return [url.split('/').at(-2), (await statementOf(init)).devices!.sort()]
      })))

      it('with everyone who may use each nursery', async () => {
        const nursery = await newNursery()
        const second = await secondRoom(nursery)
        const owner = await newPhone(nursery)
        const soon = new Date(Date.now() + 3_600_000)
        const sitter = await newPhone(nursery, 'sitter', { ends: soon, rooms: [second] })
        await newPhone(nursery, 'sitter', { ends: new Date(Date.now() - 1000) })
        const revoked = await newPhone(nursery, 'caregiver')
        await pool.query('update devices set revoked_at = now() where id = $1', [revoked.id])
        const removed = await newPhone(nursery, 'caregiver')
        await pool.query('update members set removed_at = now() where id = (select member_id from devices where id = $1)', [removed.id])
        await newPhone(await newNursery())
        switchOn(nursery.household, 'not-an-id')
        const before = Date.now()
        await runScheduled(hour)
        expect(await lists()).toEqual({ [nursery.nursery]: [nursery.id, owner.id].sort(), [second]: [owner.id, sitter.id].sort() })
        expect((await statementOf(service.mock.calls[0][1])).at).toBeGreaterThanOrEqual(before)
      })

      it('with nobody for a nursery without phones, a removed one and a deleted family', async () => {
        const nursery = await newNursery()
        const removed = await secondRoom(nursery)
        const longGone = await secondRoom(nursery)
        await pool.query('update monitors set removed_at = now() where id = $1', [removed])
        await pool.query("update monitors set removed_at = now() - interval '2 days' where id = $1", [longGone])
        const deleted = await newNursery()
        await newPhone(deleted)
        await pool.query('update households set deleted_at = now() where id = $1', [deleted.household])
        switchOn(nursery.household, deleted.household)
        await runScheduled(hour)
        expect(await lists()).toEqual({ [nursery.nursery]: [nursery.id], [removed]: [], [deleted.nursery]: [] })
      })

      it('even if LiveKit does not answer, but not on other runs or where the service is off', async () => {
        const nursery = await newNursery()
        await runScheduled(hour)
        queries.mockClear()
        await runScheduled(new Date(hour.getTime() + 5 * 60_000))
        switchOn(nursery.household)
        await runScheduled(new Date(hour.getTime() + 5 * 60_000))
        expect(queries).not.toHaveBeenCalled()
        expect(service).not.toHaveBeenCalled()
        liveKit.rooms.keys = () => { throw new Error('timeout') }
        try {
          await runScheduled(hour)
        } finally {
          delete (liveKit.rooms as Partial<typeof liveKit.rooms>).keys
        }
        expect(told()).toEqual([[nursery.nursery, 'access']])
      })

      it('without stopping sitters from expiring when the service or its settings fail', async () => {
        const nursery = await newNursery()
        switchOn(nursery.household)
        service.mockImplementation(async () => { throw new Error('unreachable') })
        await expect(runScheduled(hour)).resolves.toBeUndefined()
      })
    })

    it('still says so when only the LiveKit room stays open', async () => {
      const nursery = await newNursery()
      const owner = await newPhone(nursery)
      const phone = await newPhone(nursery, 'caregiver')
      switchOn(nursery.household)
      liveKit.deleteRoom.mockRejectedValue(new Error('timeout'))
      expect((await remove(`/family-devices/${phone.id}`, owner)).body.disconnected).toBe(false)
    })

    it('goes on closing the LiveKit room after the response, until it is closed', async () => {
      const nursery = await newNursery()
      const owner = await newPhone(nursery)
      const phone = await newPhone(nursery, 'caregiver')
      const { rows: [{ room_name: old }] } = await pool.query('select room_name from monitors where id = $1', [nursery.nursery])
      liveKit.deleteRoom.mockRejectedValue(new Error('timeout'))
      mayGoOn = true
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      try {
        expect((await remove(`/family-devices/${phone.id}`, owner)).body.disconnected).toBe(false)
        expect(afterwards).toHaveLength(1)
        liveKit.deleteRoom.mockClear()
        liveKit.deleteRoom.mockRejectedValueOnce(new Error('timeout')).mockRejectedValueOnce(new Error('timeout')).mockResolvedValue(undefined)
        await finish(afterwards[0])
        // Twice in vain, then closed, and only ever the room that was replaced.
        expect(liveKit.deleteRoom.mock.calls).toEqual([[old], [old], [old]])
      } finally {
        vi.useRealTimers()
      }
    })

    it.each<[string, (nursery: Device, owner: Device) => Promise<unknown>]>([
      ['an iPad joined another family', async (nursery, owner) => claim(await newNursery(), owner, { replaceNurseryId: nursery.nursery })],
      ['a room was removed', async (nursery, owner) => {
        await secondRoom(nursery)
        return (await remove(`/nurseries/${nursery.nursery}`, owner)).body
      }]
    ])('goes on closing the LiveKit room after the response when %s', async (_, change) => {
      const nursery = await newNursery()
      const owner = await newPhone(nursery)
      const { rows: [{ room_name: old }] } = await pool.query('select room_name from monitors where id = $1', [nursery.nursery])
      liveKit.deleteRoom.mockRejectedValue(new Error('timeout'))
      mayGoOn = true
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      try {
        expect(await change(nursery, owner)).toMatchObject({ disconnected: false })
        expect(afterwards).toHaveLength(1)
        liveKit.deleteRoom.mockReset().mockResolvedValue(undefined)
        await finish(afterwards[0])
        expect(liveKit.deleteRoom).toHaveBeenCalledWith(old)
      } finally {
        vi.useRealTimers()
      }
    })

    it('doesn’t close a room again that is closed, while it goes on with another', async () => {
      const nursery = await newNursery()
      await secondRoom(nursery)
      const owner = await newPhone(nursery)
      const phone = await newPhone(nursery, 'caregiver')
      const { rows } = await pool.query('select room_name from monitors where household_id = $1', [nursery.household])
      const [closes, stays] = rows.map(row => row.room_name as string)
      liveKit.deleteRoom.mockImplementation(async room => { if (room === stays) throw new Error('timeout') })
      mayGoOn = true
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      try {
        expect((await remove(`/family-devices/${phone.id}`, owner)).body.disconnected).toBe(false)
        expect(liveKit.deleteRoom).toHaveBeenCalledWith(closes)
        liveKit.deleteRoom.mockReset().mockResolvedValue(undefined)
        await finish(afterwards[0])
        expect(liveKit.deleteRoom.mock.calls).toEqual([[stays]])
      } finally {
        vi.useRealTimers()
      }
    })

    it('changes nothing where the service is off: no call, no more queries', async () => {
      mayGoOn = true
      const nursery = await newNursery()
      await secondRoom(nursery)
      const owner = await newPhone(nursery)
      const removing = async () => {
        const phone = await newPhone(nursery, 'caregiver')
        queries.mockClear()
        expect((await remove(`/family-devices/${phone.id}`, owner)).body).toEqual({ revoked: true, disconnected: true })
        return queries.mock.calls.length
      }
      // Signed in; locked, checked and removed in one go.
      expect(await removing()).toBe(4)
      switchOn((await newNursery()).household)
      expect(await removing()).toBe(4)
      expect(service).not.toHaveBeenCalled()
      expect(afterwards).toEqual([])
    })
  })

  describe('checking on behalf of a sleeping iPad', () => {
    const check = async (pass: unknown) => {
      const response = await call(connectionCheck, '/connection-check', { pass })
      return response.ok ? (await response.json() as { reached: boolean }).reached : response.status
    }

    it('goes the way a wake would, without touching the database', async () => {
      const nursery = await newNursery()
      idleOn(nursery.household)
      const { pass } = await askTicket(nursery)
      service.mockImplementation(async () => Response.json({ connectedDevice: nursery.id, asleep: true }))
      queries.mockClear()
      expect(await check(pass)).toBe(true)
      expect(service.mock.calls[0][0]).toBe(`https://connection.test/v1/nurseries/${nursery.nursery}/check`)
      expect(queries).not.toHaveBeenCalled()
    })

    it('says no once the family is switched off, the service fails, or it has lost the iPad', async () => {
      const nursery = await newNursery()
      idleOn(nursery.household)
      const { pass } = await askTicket(nursery)
      service.mockImplementation(async () => Response.json({ connectedDevice: null, asleep: false }))
      expect(await check(pass)).toBe(false)
      // Another iPad took over this nursery; the pass still says what this one was.
      service.mockImplementation(async () => Response.json({ connectedDevice: randomUUID(), asleep: true }))
      expect(await check(pass)).toBe(false)
      service.mockImplementation(async () => new Response(null, { status: 401 }))
      expect(await check(pass)).toBe(false)
      service.mockClear()
      vi.stubEnv('IDLE_HOUSEHOLDS', '')
      expect(await check(pass)).toBe(false)
      idleOn()
      expect(await check(pass)).toBe(false)
      expect(service).not.toHaveBeenCalled()
    })

    it('passes on that it is asked too often, without asking again', async () => {
      const nursery = await newNursery()
      idleOn(nursery.household)
      const { pass } = await askTicket(nursery)
      service.mockImplementation(async () => new Response('{}', { status: 429 }))
      expect(await check(pass)).toBe(429)
      expect(service).toHaveBeenCalledTimes(1)
    })

    it('refuses anything but a pass we signed that has not run out', async () => {
      const nursery = await newNursery()
      idleOn(nursery.household)
      const { pass, ticket } = await askTicket(nursery)
      for (const wrong of [undefined, 7, 'x'.repeat(3000)]) expect(await check(wrong)).toBe(400)
      for (const wrong of ['', 'x.y', ticket, `${pass}x.y`]) expect(await check(wrong)).toBe(401)
      vi.stubEnv('CONNECTION_SIGNING_KEY', signingKeyOf(generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey))
      expect(await check(pass)).toBe(401)
      vi.stubEnv('CONNECTION_SIGNING_KEY', signingKeyOf(privateKey))
      vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 13 * 60 * 60_000)
      expect(await check(pass)).toBe(401)
      expect(service).not.toHaveBeenCalled()
    })
  })

  describe('an iPad that is out of LiveKit', () => {
    const roomOf = async ({ nursery }: Device): Promise<string> => (await pool.query('select room_name from monitors where id = $1', [nursery])).rows[0].room_name
    const listed = async (phone: Device) =>
      (await (await call(nurseries, '/nurseries', {}, phone, 'GET')).json() as { nurseries: Record<string, unknown>[] }).nurseries[0]
    const says = (status: object) => service.mockImplementation(async () => Response.json(status))

    it('may leave only where its own switch is on too, and only an iPad hears of it', async () => {
      const nursery = await newNursery()
      const phone = await newPhone(nursery)
      const idle = async (device: Device) => (await (await call(mediaToken, '/media-token', {}, device)).json() as { idle?: boolean }).idle
      directOn(nursery.household)
      expect(await idle(nursery)).toBeUndefined()
      switchOn()
      vi.stubEnv('IDLE_HOUSEHOLDS', nursery.household)
      expect(await idle(nursery)).toBeUndefined()
      idleOn(nursery.household)
      expect(await idle(nursery)).toBe(true)
      expect(await idle(phone)).toBeUndefined()
    })

    it('is ready while it sleeps, on once it is called, and off when the service has lost it', async () => {
      const nursery = await newNursery()
      const phone = await newPhone(nursery)
      idleOn(nursery.household)
      says({ connectedDevice: nursery.id, asleep: true })
      expect(await listed(phone)).toMatchObject({ online: true, capture: 'ready', asleep: true, lastSeenAt: expect.any(String) })
      const [url, init] = service.mock.calls[0]
      expect([init.method, url]).toEqual(['GET', `https://connection.test/v1/nurseries/${nursery.nursery}`])
      expect(await statementOf(init)).toMatchObject({ method: 'GET', path: `/v1/nurseries/${nursery.nursery}` })
      const { rows: [{ last_seen_at }] } = await pool.query('select last_seen_at from devices where id = $1', [nursery.id])
      expect(Date.now() - last_seen_at.getTime()).toBeLessThan(60_000)

      // It never reads Ready where the iPad said that something is wrong, whatever its word for it.
      for (const [capture, shown] of [['failed', 'failed'], ['camera', 'camera'], ['a newer word', 'failed']]) {
        says({ connectedDevice: nursery.id, asleep: true, capture })
        expect(await listed(phone)).toMatchObject({ online: true, capture: shown, asleep: true })
      }

      says({ connectedDevice: nursery.id, asleep: false })
      expect(await listed(phone)).toMatchObject({ online: true, capture: null, returning: true })
      for (const status of [{ connectedDevice: null, asleep: false }, { connectedDevice: randomUUID(), asleep: true }]) {
        says(status)
        expect(await listed(phone)).toMatchObject({ online: false, capture: null })
      }
      service.mockImplementation(async () => new Response(null, { status: 500 }))
      expect(await listed(phone)).toMatchObject({ online: null, capture: null })
    })

    it('is known to be asleep without the database, which is asked as soon as it is not where it was', async () => {
      const nursery = await newNursery()
      const phone = await newPhone(nursery)
      idleOn(nursery.household)
      useMarksForTests(fakeMarks())
      const look = async (pass?: string) => {
        queries.mockClear()
        const response = await nurseries(new Request('https://riselight.test/nurseries', {
          headers: { authorization: `Device ${phone.id}.${phone.secret}`, ...(pass && { 'x-riselight-pass': pass }) }
        }), { ip: '10.1.0.1' } as never)
        const body = await response.json() as { pass: string; presence?: Record<string, object> }
        return { ...body, asked: queries.mock.calls.length > 0 }
      }
      says({ connectedDevice: nursery.id, asleep: true })
      const first = await look()
      const second = await look(first.pass)
      expect([first.asked, second.asked]).toEqual([true, false])
      expect(second.presence![nursery.nursery]).toMatchObject({ online: true, capture: 'ready', asleep: true })
      // Called, or in a room that isn't the one this phone was let into.
      says({ connectedDevice: nursery.id, asleep: false })
      const called = await look(second.pass)
      expect(called.asked).toBe(true)
      // That is known now.
      expect((await look(called.pass)).asked).toBe(false)
      // Another iPad took over, and the service can't be reached.
      says({ connectedDevice: randomUUID(), asleep: true })
      expect((await look(second.pass)).asked).toBe(true)
      service.mockImplementation(async () => new Response(null, { status: 500 }))
      expect((await look(called.pass)).asked).toBe(true)
    })

    describe('while a phone is watching', () => {
      const look = async (phone: Device, pass?: string) => {
        const response = await nurseries(new Request('https://riselight.test/nurseries', {
          headers: { authorization: `Device ${phone.id}.${phone.secret}`, ...(pass && { 'x-riselight-pass': pass }) }
        }), { ip: '10.1.0.1' } as never)
        return { status: response.status, body: await response.json() as { pass: string; presence?: Record<string, object> } }
      }
      const HOUR = 3_600_000
      const ASLEEP_AFTER = 5 * 60_000
      afterEach(() => { vi.useRealTimers() })

      // The real functions through a night of eight hours: the job every five minutes, two iPads that
      // ask just after every full hour, and pages that are open for six of the hours.
      it.each([
        ['one page', [17]], ['four pages', [3, 17, 38, 59]]
      ])('wakes the database once an hour and no more, with %s left open', async (_what, seconds) => {
        const nursery = await newNursery()
        const room = await secondRoom(nursery)
        const secret = randomSecret()
        const { rows: [{ id }] } = await pool.query(
          `insert into devices (household_id, monitor_id, display_name, role, kind, credential_hash) values ($1, $2, 'iPad', 'monitor', 'nursery', $3) returning id`,
          [nursery.household, room, credentialHash(secret)])
        const iPads: Device[] = [nursery, { ...nursery, id, secret, nursery: room }]
        const phones = await Promise.all(seconds.map((_, index) => newPhone(nursery, index ? 'admin' : 'owner')))
        idleOn(nursery.household)
        vi.stubEnv('DIRECT_HOUSEHOLDS', nursery.household)
        useMarksForTests(fakeMarks())
        service.mockImplementation(async url => Response.json({ connectedDevice: iPads.find(iPad => url.includes(iPad.nursery))!.id, asleep: true }))

        const start = (Math.floor(Date.now() / HOUR) + 1) * HOUR
        const events: [number, () => Promise<unknown>][] = []
        for (let at = 0; at < 8 * HOUR; at += 5 * 60_000) events.push([at + 2_000, () => runScheduled(new Date())])
        for (let at = 0; at < 8 * HOUR; at += HOUR) iPads.forEach((iPad, index) => events.push([at + 30_000 + index * 1_000, async () =>
          expect((await call(directAccess, '/direct-access', undefined, iPad, 'GET')).status).toBe(200)]))
        let looks = 0
        phones.forEach((phone, index) => {
          let pass: string | undefined
          for (let at = HOUR + 2 * 60_000 + seconds[index] * 1_000; at < 7 * HOUR; at += 60_000) events.push([at, async () => {
            service.mockClear()
            const answer = await look(phone, pass)
            pass = answer.body.pass
            looks++
            // With a pass or without one, the service is asked about both iPads.
            expect([answer.status, service.mock.calls.length]).toEqual([200, 2])
          }])
        })
        const asked: number[] = []
        queries.mockReset().mockImplementation(() => { asked.push(Date.now() - start) })
        vi.useFakeTimers({ toFake: ['Date'] })
        for (const [at, event] of events.sort(([a], [b]) => a - b)) {
          vi.setSystemTime(start + at)
          await event()
        }
        vi.useRealTimers()
        queries.mockReset()

        expect(looks).toBe(358 * phones.length)
        const wakings = asked.filter((at, index) => !index || at - asked[index - 1] >= ASLEEP_AFTER)
        expect(wakings.map(at => at / HOUR | 0)).toEqual([0, 1, 2, 3, 4, 5, 6, 7])
        // Always by the job itself. What follows is over within a minute and a half, the looks at opening a page aside.
        expect(wakings.every(at => at % HOUR === 2_000)).toBe(true)
        expect(asked.filter(at => at % HOUR > 80_000).every(at => at < HOUR + 4 * 60_000)).toBe(true)
      }, 60_000)

      it('a removed phone is refused at once where iPads are in LiveKit, and within the hour where they rest, if the note of it can’t be saved', async () => {
        const start = (Math.floor(Date.now() / HOUR) + 1) * HOUR + 10 * 60_000
        const now = vi.spyOn(Date, 'now')
        for (const resting of [false, true]) {
          now.mockReturnValue(start)
          const nursery = await newNursery()
          const [owner, phone] = [await newPhone(nursery), await newPhone(nursery, 'caregiver')]
          const roomName = async () => (await pool.query('select room_name from monitors where id = $1', [nursery.nursery])).rows[0].room_name as string
          if (resting) idleOn(nursery.household)
          else liveKit.rooms.set(await roomName(), [[nursery.id, 'monitor', 'ready']])
          says({ connectedDevice: nursery.id, asleep: true })
          useMarksForTests({ ...fakeMarks(), write: async () => { throw new Error('unavailable') } })
          const { body: { pass } } = await look(phone)
          expect((await call(devices, `/family-devices/${phone.id}`, undefined, owner, 'DELETE')).status).toBe(200)
          if (!resting) {
            // Its iPad is in the new room now, as everybody was put out of the old one.
            liveKit.rooms.set(await roomName(), [[nursery.id, 'monitor', 'ready']])
            for (const name of liveKit.rooms.keys()) if (name !== await roomName()) liveKit.rooms.delete(name)
            expect((await look(phone, pass)).status).toBe(401)
            continue
          }
          now.mockReturnValue(start + 49 * 60_000)
          const late = await look(phone, pass)
          // Whether the iPad is on, and nothing else.
          expect(Object.keys(late.body).sort()).toEqual(['accessEndsInSeconds', 'pass', 'presence'])
          expect(Object.keys(late.body.presence!)).toEqual([nursery.nursery])
          now.mockReturnValue(start + 51 * 60_000)
          expect((await look(phone, late.body.pass)).status).toBe(401)
        }
      })
    })

    it('goes by LiveKit alone where the switch is off, and wherever the iPad is in its room', async () => {
      const nursery = await newNursery()
      const phone = await newPhone(nursery)
      directOn(nursery.household)
      expect(await listed(phone)).toMatchObject({ online: false })
      expect(service).not.toHaveBeenCalled()
      idleOn(nursery.household)
      says({ connectedDevice: null, asleep: false })
      liveKit.rooms.set(await roomOf(nursery), [[nursery.id, 'monitor']])
      expect(await listed(phone)).toMatchObject({ online: true })
      // Asked for next to LiveKit, and not waited for: it must not end up in the next test.
      await vi.waitFor(() => expect(service).toHaveBeenCalledOnce())
    })

    it('never says that one is on its way where the switch is off, even as it joins', async () => {
      const nursery = await newNursery()
      const phone = await newPhone(nursery)
      directOn(nursery.household)
      liveKit.rooms.set(await roomOf(nursery), [[nursery.id, 'monitor']])
      const said = await listed(phone)
      expect(said).not.toHaveProperty('returning')
      expect(said).not.toHaveProperty('asleep')
      expect(service).not.toHaveBeenCalled()
    })

    it('is called to show which iPad it is, and told once it is there', async () => {
      const nursery = await newNursery()
      const phone = await newPhone(nursery)
      const room = await roomOf(nursery)
      idleOn(nursery.household)
      service.mockImplementation(async url => {
        if (url.endsWith('/wake')) liveKit.rooms.set(room, [[nursery.id, 'monitor', 'ready']])
        return Response.json({ connectedDevice: nursery.id, asleep: !liveKit.rooms.has(room) })
      })
      const response = await call(nurseries, `/nurseries/${nursery.nursery}`, { identify: true }, phone)
      expect(await response.json()).toEqual({ shown: true })
      expect(liveKit.updateRoomMetadata).toHaveBeenCalledExactlyOnceWith(room, expect.stringContaining('identify'))
      expect(told().map(([, action]) => action)).toContain('wake')
    })

    it('says it does not know when a called iPad does not come', async () => {
      const nursery = await newNursery()
      const phone = await newPhone(nursery)
      idleOn(nursery.household)
      says({ connectedDevice: nursery.id, asleep: true })
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: Date.now() })
      try {
        const asking = call(nurseries, `/nurseries/${nursery.nursery}`, { identify: true }, phone)
        await finish(asking)
        expect(await (await asking).json()).toEqual({ shown: false, reason: 'unknown' })
      } finally {
        vi.useRealTimers()
      }
      expect(liveKit.updateRoomMetadata).not.toHaveBeenCalled()
    })

    it('is called when a phone renames it, to show its new name', async () => {
      const nursery = await newNursery()
      const phone = await newPhone(nursery)
      idleOn(nursery.household)
      liveKit.updateRoomMetadata.mockRejectedValue(Object.assign(new Error('gone'), { status: 404 }))
      expect((await call(nurseries, `/nurseries/${nursery.nursery}`, { displayName: 'Attic' }, phone)).status).toBe(200)
      expect(told()).toEqual([[nursery.nursery, 'wake']])
    })
  })
})
