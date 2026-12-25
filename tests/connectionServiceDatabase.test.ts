// Our server's side of the connection service, against a real Postgres (see
// monitorDatabase.test.ts) and a stand-in for the service. The service has its
// own tests in services/connection.
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { useQueryForTests, type Query } from '../netlify/functions/_lib/db'
import bootstrap from '../netlify/functions/monitor-bootstrap'
import mediaToken from '../netlify/functions/media-token'
import connectionCheck from '../netlify/functions/connection-check'
import connectionTicket from '../netlify/functions/connection-ticket'
import { credentialHash } from '../netlify/functions/_lib/server'
import { migrate } from '../scripts/lib/migrations.mjs'
import { importPublicKey, readStatement } from '../utils/connectionProtocol'
import { randomSecret } from '../utils/monitorSecurity'

const databaseUrl = process.env.MONITOR_TEST_DATABASE_URL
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

const call = (handler: typeof mediaToken, path: string, body: unknown = {}, device?: Device) => handler(new Request(`https://riselight.test${path}`, {
  method: 'POST', body: JSON.stringify(body),
  headers: { 'content-type': 'application/json', ...(device && { authorization: `Device ${device.id}.${device.secret}` }) }
}), { ip: `10.1.0.${++ip % 250}` } as never)
const askTicket = async (device: Device) => await (await call(connectionTicket, '/connection-ticket', {}, device)).json() as
  { enabled: boolean; url: string; ticket: string; pass: string }

const newNursery = async (): Promise<Device> => {
  const response = await call(bootstrap, '/monitor-bootstrap', { displayName: 'Nursery' })
  const { credential } = await response.json() as { credential: { deviceId: string; secret: string } }
  const { rows: [row] } = await pool.query('select household_id, monitor_id from devices where id = $1', [credential.deviceId])
  return { id: credential.deviceId, secret: credential.secret, household: row.household_id, nursery: row.monitor_id }
}
const newPhone = async (nursery: Device): Promise<Device> => {
  const secret = randomSecret()
  const { rows: [member] } = await pool.query(
    `insert into members (household_id, display_name, access_role) values ($1, 'Mom', 'owner') returning id`, [nursery.household])
  const { rows: [device] } = await pool.query(
    `insert into devices (household_id, monitor_id, member_id, display_name, role, kind, credential_hash)
     values ($1, $2, $3, 'Phone', 'owner', 'member', $4) returning id`, [nursery.household, nursery.nursery, member.id, credentialHash(secret)])
  return { ...nursery, id: device.id, secret }
}
const switchOn = (...households: string[]) => vi.stubEnv('CONNECTION_HOUSEHOLDS', households.join(', '))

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
    }) as Query)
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
    vi.stubGlobal('fetch', (url: string, init: RequestInit) => service(url, init))
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    service.mockReset().mockImplementation(async () => Response.json({ connectedDevice: 'ipad', asleep: true }))
  })

  afterEach(() => {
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

  it('gives phones no ticket, and removed or unknown iPads a 401', async () => {
    const nursery = await newNursery()
    const phone = await newPhone(nursery)
    switchOn(nursery.household)
    expect(await askTicket(phone)).toEqual({ enabled: false })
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
    for (const [name, value] of [['CONNECTION_SIGNING_KEY', 'not a key'], ['CONNECTION_SERVICE_URL', 'not a url']]) {
      vi.stubEnv(name, value)
      expect((await call(mediaToken, '/media-token', {}, phone)).status).toBe(200)
    }
    expect(service).not.toHaveBeenCalled()
  })

  describe('checking on behalf of a sleeping iPad', () => {
    const check = async (pass: unknown) => {
      const response = await call(connectionCheck, '/connection-check', { pass })
      return response.ok ? (await response.json() as { reached: boolean }).reached : response.status
    }

    it('goes the way a wake would, without touching the database', async () => {
      const nursery = await newNursery()
      switchOn(nursery.household)
      const { pass } = await askTicket(nursery)
      queries.mockClear()
      expect(await check(pass)).toBe(true)
      expect(service.mock.calls[0][0]).toBe(`https://connection.test/v1/nurseries/${nursery.nursery}/check`)
      expect(queries).not.toHaveBeenCalled()
    })

    it('says no once the family is switched off, the service fails, or it has lost the iPad', async () => {
      const nursery = await newNursery()
      switchOn(nursery.household)
      const { pass } = await askTicket(nursery)
      service.mockImplementation(async () => Response.json({ connectedDevice: null, asleep: false }))
      expect(await check(pass)).toBe(false)
      service.mockImplementation(async () => new Response(null, { status: 401 }))
      expect(await check(pass)).toBe(false)
      service.mockClear()
      switchOn()
      expect(await check(pass)).toBe(false)
      expect(service).not.toHaveBeenCalled()
    })

    it('refuses anything but a pass we signed that has not run out', async () => {
      const nursery = await newNursery()
      switchOn(nursery.household)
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
})
