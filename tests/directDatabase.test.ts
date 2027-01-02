// Who our server vouches for on a direct connection, against a real Postgres.
// Runs only when MONITOR_TEST_DATABASE_URL points at a disposable database.
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// The room's list of who is in it; nobody is.
vi.mock('livekit-server-sdk', async original => ({
  ...await original<typeof import('livekit-server-sdk')>(),
  RoomServiceClient: class {
    listRooms = async () => []
    listParticipants = async () => []
    deleteRoom = async () => undefined
  }
}))

import { useQueryForTests } from '../netlify/functions/_lib/db'
import { credentialHash } from '../netlify/functions/_lib/server'
import connectionTicket from '../netlify/functions/connection-ticket'
import directAccess from '../netlify/functions/direct-access'
import directGrant from '../netlify/functions/direct-grant'
import mediaToken from '../netlify/functions/media-token'
import nurseries from '../netlify/functions/nurseries'
import roomControl from '../netlify/functions/room-control'
import { migrate } from '../scripts/lib/migrations.mjs'
import { GRANT_LIFETIME_MS } from '../utils/connectionProtocol'
import { checkGrant } from '../utils/direct/grant'
import { randomSecret } from '../utils/monitorSecurity'
import { transactionsOn } from './helpers/transactionsOn'

const url = process.env.MONITOR_TEST_DATABASE_URL
// Postgres on a busy CI machine: a test can take longer than the usual 5 seconds.
vi.setConfig({ testTimeout: 20_000 })
const schema = `direct_${randomUUID().replace(/-/g, '')}`
const fingerprint = `AB${':0A'.repeat(31)}`
let pool: pg.Pool
let address = 0
interface Device { id: string; secret: string }
const one = async (text: string, params: unknown[]) => (await pool.query(text, params)).rows[0] as { id: string }

const call = async (handler: typeof directGrant, path: string, device: Device, body?: unknown, client = 'riselight-web; api=2') => {
  const response = await handler(new Request(`https://riselight.test${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    body: body === undefined ? undefined : JSON.stringify(body),
    headers: { 'x-riselight-client': client, 'content-type': 'application/json', authorization: `Device ${device.id}.${device.secret}` }
  }), { ip: `10.3.0.${address++ & 255}` } as never)
  return { status: response.status, body: await response.json() as Record<string, any> }
}
const askGrant = (device: Device, body: object = {}) => call(directGrant, '/direct-grant', device, { fingerprint, ...body })

describe.skipIf(!url)('direct streaming on Postgres', () => {
  let household: string
  let [maya, leo] = ['', '']
  let ipad: Device
  const device = async (monitor: string, member: string | null): Promise<Device> => {
    const secret = randomSecret()
    const { id } = await one(`insert into devices (household_id, monitor_id, member_id, display_name, kind, credential_hash)
      values ($1, $2, $3, 'Device', $4, $5) returning id`, [household, monitor, member, member ? 'member' : 'nursery', credentialHash(secret)])
    return { id, secret }
  }
  const phone = async (role: string, { ends = null as Date | null, rooms = [] as string[] } = {}): Promise<Device> => {
    const { id } = await one(`insert into members (household_id, display_name, access_role, access_expires_at) values ($1, $2, $3, $4) returning id`, [household, role, role, ends])
    for (const room of rooms) {
      await pool.query('insert into member_nurseries (member_id, monitor_id) values ($1, $2)', [id, room])
    }
    return device(rooms[0] ?? maya, id)
  }

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: url })
    await admin.connect()
    await admin.query(`create schema ${schema}`)
    await admin.query(`set search_path to ${schema}`)
    await migrate(admin)
    await admin.end()
    pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` })
    useQueryForTests(async (text, params) => (await pool.query(text, params)).rows, transactionsOn(pool))
  })
  afterAll(async () => {
    useQueryForTests(null)
    vi.unstubAllEnvs()
    await pool.query(`drop schema ${schema} cascade`)
    await pool.end()
  })
  beforeEach(async () => {
    vi.stubEnv('CREDENTIAL_PEPPER', 'integration-test-pepper-with-enough-entropy')
    ;({ id: household } = await one('insert into households default values returning id', []))
    const room = async (name: string) => (await one('insert into monitors (household_id, room_name, display_name) values ($1, new_monitor_room_name(), $2) returning id', [household, name])).id
    ;[maya, leo] = [await room('Maya'), await room('Leo')]
    ipad = await device(maya, null)
    vi.stubEnv('CONNECTION_SIGNING_KEY', generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64url'))
    // Nothing listens there: no phone may have to wait for the service.
    vi.stubEnv('CONNECTION_SERVICE_URL', 'http://127.0.0.1:9')
    vi.stubEnv('CONNECTION_HOUSEHOLDS', household)
    vi.stubEnv('DIRECT_HOUSEHOLDS', household)
    vi.stubEnv('LIVEKIT_URL', 'wss://livekit.test')
    vi.stubEnv('LIVEKIT_API_KEY', 'key')
    vi.stubEnv('LIVEKIT_API_SECRET', 'secret-secret-secret-secret-secret')
  })

  it('vouches for each device as what it is', async () => {
    for (const [asking, kind] of [[ipad, 'nursery'], [await phone('owner'), 'member']] as const) {
      const { body } = await askGrant(asking, kind === 'member' ? { nurseryId: maya } : {})
      expect(await checkGrant(body.grant, { publicKey: body.publicKey, kind, nursery: maya, device: asking.id, fingerprint, now: Date.now() }))
        .toMatchObject({ aud: 'stream', kind })
    }
  })

  it("ends a sitter's grant with their access, and gives none for another room", async () => {
    const ends = new Date(Date.now() + 3_600_000)
    const sitter = await phone('sitter', { ends, rooms: [maya] })
    const { body } = await askGrant(sitter, { nurseryId: maya })
    const { exp, at } = JSON.parse(Buffer.from(body.grant.split('.')[0], 'base64url').toString())
    expect(exp).toBe(ends.getTime())
    expect(exp - at).toBeLessThan(GRANT_LIFETIME_MS)
    expect((await askGrant(sitter, { nurseryId: leo })).status).toBe(404)
  })

  it('names to the iPad exactly the phones that may watch its room', async () => {
    const owner = await phone('owner')
    const mine = await phone('sitter', { ends: new Date(Date.now() + 3_600_000), rooms: [maya] })
    await phone('sitter', { ends: new Date(Date.now() + 3_600_000), rooms: [leo] })
    await phone('sitter', { ends: new Date(Date.now() - 1_000), rooms: [maya] })
    const revoked = await phone('caregiver')
    await pool.query('update devices set revoked_at = now() where id = $1', [revoked.id])
    const removed = await phone('caregiver')
    await pool.query('update members set removed_at = now() where id = (select member_id from devices where id = $1)', [removed.id])
    const { body } = await call(directAccess, '/direct-access', ipad)
    expect(body.devices.sort()).toEqual([owner.id, mine.id].sort())
    expect((await call(directAccess, '/direct-access', owner)).status).toBe(403)
    expect((await askGrant(revoked, { nurseryId: maya })).status).toBe(401)
  })

  it('says to the iPad whether parents may still talk, each time it asks for the phones', async () => {
    const owner = await phone('owner')
    const asks = async () => [(await call(directAccess, '/direct-access', ipad)).body, (await call(connectionTicket, '/connection-ticket', ipad, {})).body]
    for (const body of await asks()) expect(body).not.toHaveProperty('talk')
    // Nor does another family's listing say anything about this one.
    vi.stubEnv('TALK_HOUSEHOLDS', crypto.randomUUID())
    for (const body of await asks()) expect(body).not.toHaveProperty('talk')
    vi.stubEnv('TALK_HOUSEHOLDS', household)
    for (const body of await asks()) expect(body).toMatchObject({ devices: [expect.any(String)], talk: true })
    // It is the iPad's to know.
    expect((await call(connectionTicket, '/connection-ticket', owner, {})).body).not.toHaveProperty('talk')
  })

  it('names to the iPad exactly the phones that may change its light, and offers it to no other', async () => {
    const soon = new Date(Date.now() + 3_600_000)
    const [owner, admin, caregiver] = [await phone('owner'), await phone('admin'), await phone('caregiver')]
    const elsewhere = await phone('caregiver', { rooms: [leo] })
    const sitter = await phone('sitter', { ends: soon, rooms: [maya] })
    const revoked = await phone('caregiver')
    await pool.query('update devices set revoked_at = now() where id = $1', [revoked.id])
    const removed = await phone('admin')
    await pool.query('update members set removed_at = now() where id = (select member_id from devices where id = $1)', [removed.id])
    const offered = async (device: Device) => (await call(nurseries, '/nurseries', device)).body.canControl

    expect((await call(roomControl, '/room-control', ipad)).body).toEqual({ devices: [] })
    expect(await offered(owner)).toBeUndefined()

    vi.stubEnv('CONTROL_HOUSEHOLDS', household)
    expect((await call(roomControl, '/room-control', ipad)).body.devices.sort()).toEqual([owner.id, admin.id, caregiver.id].sort())
    for (const device of [owner, admin, caregiver, elsewhere]) expect(await offered(device)).toBe(true)
    for (const device of [sitter, ipad]) expect(await offered(device)).toBeUndefined()
    expect((await call(roomControl, '/room-control', owner)).status).toBe(403)
    expect((await call(roomControl, '/room-control', { ...ipad, secret: randomSecret() })).status).toBe(401)
  })

  it('keeps the iPhone app on LiveKit until the family is listed for it too', async () => {
    const app = 'riselight-ios; api=2'
    const owner = await phone('owner')
    const token = async (client: string) => (await call(mediaToken, '/media-token', owner, { purpose: 'audio' }, client)).body
    const ticket = async (device: Device, client: string) => (await call(connectionTicket, '/connection-ticket', device, { fingerprint }, client)).body
    const grant = async (client: string) => (await call(directGrant, '/direct-grant', owner, { fingerprint, nurseryId: maya }, client)).body

    // Today's setting for a family that streams directly in the browser.
    expect(await token(app)).not.toHaveProperty('directInApp')
    expect(await ticket(owner, app)).toEqual({ enabled: false })
    expect(await grant(app)).toEqual({ enabled: false })
    // Everything else goes on, an iPad that runs the app included.
    expect(await ticket(owner, 'riselight-web; api=2')).toMatchObject({ enabled: true })
    expect(await ticket(ipad, app)).toMatchObject({ enabled: true, devices: [owner.id] })

    vi.stubEnv('DIRECT_APP_HOUSEHOLDS', household)
    expect(await token(app)).toMatchObject({ direct: true, directInApp: true })
    expect(await token('riselight-web; api=2')).not.toHaveProperty('directInApp')
    expect(await ticket(owner, app)).toMatchObject({ enabled: true, grant: expect.any(String) })
    expect(await grant(app)).toMatchObject({ enabled: true })
    // At home it may ask for nothing else, so this says too whether there are alerts.
    expect(await ticket(owner, app)).not.toHaveProperty('alerts')
    vi.stubEnv('NOTICE_HOUSEHOLDS', household)
    vi.stubEnv('APPLE_PUSH_KEY', generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'pem', type: 'pkcs8' }).toString())
    vi.stubEnv('APPLE_PUSH_KEY_ID', 'ABCDE12345')
    expect(await ticket(owner, app)).toHaveProperty('alerts', true)
    expect(await ticket(owner, 'riselight-web; api=2')).not.toHaveProperty('alerts')
    expect(await ticket(ipad, app)).not.toHaveProperty('alerts')
    vi.stubEnv('NOTICE_HOUSEHOLDS', '')
    // It does nothing by itself.
    vi.stubEnv('DIRECT_HOUSEHOLDS', '')
    expect(await token(app)).not.toHaveProperty('directInApp')
    expect(await ticket(owner, app)).toEqual({ enabled: false })
  })

  it('lets an iPad, and only an iPad, send a sharper picture where the family is listed for it too', async () => {
    const token = async (device: Device) => (await call(mediaToken, '/media-token', device, { purpose: 'video' })).body
    expect(await token(ipad)).not.toHaveProperty('sharper')
    vi.stubEnv('SHARPER_HOUSEHOLDS', household)
    expect(await token(ipad)).toMatchObject({ direct: true, sharper: true })
    expect(await token(await phone('owner'))).not.toHaveProperty('sharper')
    // It does nothing by itself.
    vi.stubEnv('DIRECT_HOUSEHOLDS', '')
    expect(await token(ipad)).not.toHaveProperty('sharper')
  })

  it('changes nothing for a family without it', async () => {
    const owner = await phone('owner')
    const token = async () => (await call(mediaToken, '/media-token', owner, { purpose: 'video' })).body
    expect(await token()).toHaveProperty('direct', true)
    vi.stubEnv('DIRECT_HOUSEHOLDS', randomUUID())
    expect(await token()).not.toHaveProperty('direct')
    expect((await askGrant(owner, { nurseryId: maya })).body).toEqual({ enabled: false })
    vi.stubEnv('DIRECT_HOUSEHOLDS', household)
    vi.stubEnv('CONNECTION_SIGNING_KEY', '')
    expect(await token()).not.toHaveProperty('direct')
  })
})
