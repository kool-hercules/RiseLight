// Who may use LiveKit, and that nobody else gets to it by any path, against a real
// Postgres. That part runs only when MONITOR_TEST_DATABASE_URL points at a disposable database.
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const liveKit = vi.hoisted(() => ({
  /** Who is in each room, as [identity, role]. */
  rooms: new Map<string, [string, string][]>(),
  asked: vi.fn(),
  deleteRoom: vi.fn(async (_room: string): Promise<void> => undefined)
}))
vi.mock('livekit-server-sdk', async original => ({
  ...await original<typeof import('livekit-server-sdk')>(),
  RoomServiceClient: class {
    deleteRoom = liveKit.deleteRoom
    updateRoomMetadata = async () => undefined
    listRooms = async () => [...liveKit.rooms.keys()].map(name => ({ name }))
    listParticipants = async (room: string) => {
      liveKit.asked(room)
      return (liveKit.rooms.get(room) ?? []).map(([identity, role]) => ({ identity, metadata: JSON.stringify({ role }) }))
    }
  }
}))

import { useQueryForTests } from '../netlify/functions/_lib/db'
import { sendAccess } from '../netlify/functions/_lib/connection'
import { describeLiveKitRule, liveKitFamilies, liveKitIsLimited, standingOf } from '../netlify/functions/_lib/liveKitAccess'
import { credentialHash } from '../netlify/functions/_lib/server'
import connectionTicket from '../netlify/functions/connection-ticket'
import directAccess from '../netlify/functions/direct-access'
import directGrant from '../netlify/functions/direct-grant'
import { expireSitters, runScheduled } from '../netlify/functions/expire-sitters'
import mediaToken from '../netlify/functions/media-token'
import nurseries from '../netlify/functions/nurseries'
import { migrate } from '../scripts/lib/migrations.mjs'
import { randomSecret } from '../utils/monitorSecurity'

const [mine, theirs, other] = ['aaaaaaaa-1111-4111-8111-111111111111', 'bbbbbbbb-2222-4222-8222-222222222222', 'cccccccc-3333-4333-8333-333333333333']
// Postgres on a busy CI machine: a test can take longer than the usual 5 seconds.
vi.setConfig({ testTimeout: 20_000 })
afterEach(() => { vi.unstubAllEnvs() })

describe('who may use LiveKit', () => {
  it.each([undefined, '', '  ,, ', 'yes', 'aaaaaaaa-1111', `"${mine}"`])('leaves everything as it was while the setting is %j', async value => {
    vi.stubEnv('LIVEKIT_HOUSEHOLDS', value)
    vi.stubEnv('CONNECTION_HOUSEHOLDS', mine)
    expect(liveKitIsLimited()).toBe(false)
    for (const family of [mine, theirs]) expect(standingOf(family)).toBe('byHand')
    expect(await describeLiveKitRule()).toEqual({ text: expect.stringMatching(/open to every family/), warn: Boolean(value?.replace(/[\s,]/g, '')) })
  })

  it('takes either list as approval, however it is written', () => {
    vi.stubEnv('LIVEKIT_HOUSEHOLDS', `\n ${theirs.toUpperCase()} , nonsense`)
    vi.stubEnv('CONNECTION_HOUSEHOLDS', mine)
    expect([mine, theirs, other].map(standingOf)).toEqual(['byHand', 'approved', 'homeOnly'])
    expect(liveKitFamilies().sort()).toEqual([mine, theirs])
  })

})

describe('the ways to LiveKit in the code', () => {
  const root = join(import.meta.dirname, '..')
  const files = (dir: string): string[] => readdirSync(join(root, dir), { withFileTypes: true })
    .flatMap(entry => entry.isDirectory() ? files(`${dir}/${entry.name}`) : /\.(ts|mjs)$/.test(entry.name) ? [`${dir}/${entry.name}`] : [])
  const sources = files('netlify').filter(file => !file.includes('node_modules')).map(file => [file, readFileSync(join(root, file), 'utf8')] as const)
  const using = (what: RegExp): string[] => sources.filter(([, text]) => what.test(text)).map(([file]) => file)

  it('makes tokens in one place, which turns everybody else away first', () => {
    expect(using(/AccessToken/)).toEqual(['netlify/functions/media-token.ts'])
    const text = sources.find(([file]) => file.endsWith('/media-token.ts'))![1]
    expect(text.match(/new AccessToken/g)).toHaveLength(1)
    expect(text.indexOf('if (isHomeOnly(device.household_id)) {')).toBeGreaterThan(0)
    expect(text.indexOf('if (isHomeOnly(device.household_id)) {')).toBeLessThan(text.indexOf('liveKitConfig()'))
  })

  it('reads the secret in one place, and nowhere a page is built from', () => {
    expect(using(/LIVEKIT_API_SECRET/)).toEqual(['netlify/functions/_lib/server.ts'])
    expect(using(/liveKitConfig\(/).sort()).toEqual(['netlify/functions/_lib/server.ts', 'netlify/functions/media-token.ts'])
    expect(readFileSync(join(root, 'nuxt.config.ts'), 'utf8')).not.toMatch(/LIVEKIT_/)
  })
})

const url = process.env.MONITOR_TEST_DATABASE_URL
const schema = `livekit_${randomUUID().replace(/-/g, '')}`
const fingerprint = `AB${':0A'.repeat(31)}`
let pool: pg.Pool
let address = 0
interface Device { id: string; secret: string }
interface Family { id: string; room: string; roomName: string; ipad: Device; owner: Device; sitter: Device }
const WEB = 'riselight-web; api=3'
const APP = 'riselight-ios; api=3'

const call = async (handler: typeof mediaToken, path: string, device: Device, body?: unknown, client = WEB) => {
  const response = await handler(new Request(`https://riselight.test${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    body: body === undefined ? undefined : JSON.stringify(body),
    headers: { ...(client && { 'x-riselight-client': client }), 'content-type': 'application/json', authorization: `Device ${device.id}.${device.secret}` }
  }), { ip: `10.4.${address >> 8}.${address++ & 255}` } as never)
  const text = await response.text()
  return { status: response.status, text, body: JSON.parse(text) as Record<string, any> }
}
const claimsOf = (token: string) => {
  const { exp: _exp, nbf: _nbf, iat: _iat, jti: _jti, ...claims } = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString())
  return claims
}

describe.skipIf(!url)('LiveKit for approved families only, on Postgres', () => {
  const one = async (text: string, params: unknown[] = []) => (await pool.query(text, params)).rows[0]
  const family = async (): Promise<Family> => {
    const { id } = await one('insert into households default values returning id')
    const room = await one('insert into monitors (household_id, room_name, display_name) values ($1, new_monitor_room_name(), $2) returning id, room_name', [id, 'Maya'])
    const device = async (role: string | null, ends: Date | null = null): Promise<Device> => {
      const member = role && await one('insert into members (household_id, display_name, access_role, access_expires_at) values ($1, $2, $3, $4) returning id', [id, role, role, ends])
      if (role === 'sitter') await pool.query('insert into member_nurseries (member_id, monitor_id) values ($1, $2)', [member.id, room.id])
      const secret = randomSecret()
      const made = await one(`insert into devices (household_id, monitor_id, member_id, display_name, kind, credential_hash)
        values ($1, $2, $3, 'Device', $4, $5) returning id`, [id, room.id, member?.id ?? null, member ? 'member' : 'nursery', credentialHash(secret)])
      return { id: made.id, secret }
    }
    return { id, room: room.id, roomName: room.room_name, ipad: await device(null), owner: await device('owner'), sitter: await device('sitter', new Date(Date.now() + 3_600_000)) }
  }
  let ours: Family
  let friend: Family
  let stranger: Family
  const limit = (...families: Family[]) => vi.stubEnv('LIVEKIT_HOUSEHOLDS', families.map(({ id }) => id).join(','))

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: url })
    await admin.connect()
    await admin.query(`create schema ${schema}`)
    await admin.query(`set search_path to ${schema}`)
    await migrate(admin)
    await admin.end()
    pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` })
    useQueryForTests(async (text, params) => (await pool.query(text, params)).rows)
  })
  afterAll(async () => {
    useQueryForTests(null)
    await pool.query(`drop schema ${schema} cascade`)
    await pool.end()
  })
  beforeEach(async () => {
    vi.clearAllMocks()
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    liveKit.rooms.clear()
    vi.stubEnv('CREDENTIAL_PEPPER', 'integration-test-pepper-with-enough-entropy')
    vi.stubEnv('CONNECTION_SIGNING_KEY', generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64url'))
    vi.stubEnv('CONNECTION_SERVICE_URL', 'http://127.0.0.1:9')
    vi.stubEnv('LIVEKIT_URL', 'wss://livekit.test')
    vi.stubEnv('LIVEKIT_API_KEY', 'key')
    vi.stubEnv('LIVEKIT_API_SECRET', 'secret-secret-secret-secret-secret')
    ;[ours, friend, stranger] = [await family(), await family(), await family()]
    // As in production: one family, set up by hand.
    for (const list of ['CONNECTION', 'DIRECT', 'DIRECT_APP', 'IDLE', 'TALK']) vi.stubEnv(`${list}_HOUSEHOLDS`, ours.id)
  })
  afterEach(() => { vi.restoreAllMocks() })

  const asks = ['audio', 'video', 'talk', undefined].flatMap(purpose => [WEB, APP, 'riselight-android; api=3', 'riselight-web; api=2', 'riselight-ios; api=2', 'riselight-web; api=99', ''].map(client => ({ purpose, client })))

  it.each(asks)('gives no device of any other family a token ($purpose, "$client")', async ({ purpose, client }) => {
    limit(ours, friend)
    vi.stubEnv('TALK_HOUSEHOLDS', stranger.id)
    for (const device of [stranger.ipad, stranger.owner, stranger.sitter]) {
      for (const nurseryId of [undefined, stranger.room, ours.room, friend.room]) {
        const { text, status } = await call(mediaToken, '/media-token', device, { purpose, nurseryId }, client)
        expect(text).not.toMatch(/eyJ|livekit|wsUrl|"token"|roomName/i)
        expect(text).not.toContain(stranger.roomName)
        if (nurseryId === ours.room || nurseryId === friend.room) expect(status).toBeGreaterThanOrEqual(400)
      }
    }
  })

  it('tells such a family that it watches at home, with all it needs for that', async () => {
    limit(ours)
    const ask = async (device: Device, client = WEB) => (await call(mediaToken, '/media-token', device, { purpose: 'video' }, client)).body
    const nursery = { id: stranger.room, displayName: 'Maya' }
    expect(await ask(stranger.owner)).toEqual({ homeOnly: true, role: 'owner', purpose: 'video', nursery, nurseryCount: 1, direct: true })
    expect(await ask(stranger.owner, APP)).toMatchObject({ homeOnly: true, direct: true, directInApp: true })
    expect(await ask(stranger.ipad)).toMatchObject({ homeOnly: true, direct: true, nursery })
    for (const device of [stranger.owner, stranger.sitter, stranger.ipad]) for (const client of [WEB, APP]) {
      expect((await call(connectionTicket, '/connection-ticket', device, { fingerprint, ...(device !== stranger.ipad && { purpose: 'video' }) }, client)).body)
        .toMatchObject({ enabled: true, url: expect.any(String), ticket: expect.any(String), grant: expect.any(String) })
      expect((await call(directGrant, '/direct-grant', device, { fingerprint }, client)).body).toMatchObject({ enabled: true, grant: expect.any(String) })
    }
    expect((await call(directAccess, '/direct-access', stranger.ipad)).body.devices.sort()).toEqual([stranger.owner.id, stranger.sitter.id].sort())
  })

  it('never looks for such a family in LiveKit, nor says that its iPad is off when it can’t know', async () => {
    limit(ours)
    const { body } = await call(nurseries, '/nurseries', stranger.owner)
    expect(body).toMatchObject({ homeOnly: true, nurseries: [{ id: stranger.room, online: null }] })
    expect(liveKit.asked).not.toHaveBeenCalled()
    expect((await call(nurseries, '/nurseries', ours.owner)).body).not.toHaveProperty('homeOnly')
    expect(liveKit.asked).toHaveBeenCalledWith(ours.roomName)
  })

  it('tells pages and apps from before in their own words, and never that they lost their access', async () => {
    limit(ours)
    const ask = async (device: Device, client: string) => {
      const { status, body } = await call(mediaToken, '/media-token', device, { purpose: 'video' }, client)
      return [status, body.error]
    }
    expect(await ask(stranger.owner, 'riselight-ios; api=2')).toEqual([426, 'Update RiseLight to go on watching.'])
    expect(await ask(stranger.owner, 'riselight-web; api=2')).toEqual([426, 'Reload this page to go on watching.'])
    expect(await ask(stranger.ipad, 'riselight-web; api=2')).toEqual([403, 'Reload this page to go on monitoring.'])
  })

  // A 403 is the only answer after which pages and apps from before ask for nothing any more.
  it.each([['riselight-web; api=2', 403, 'Reload this page to go on watching.'], ['', 403, 'Reload this page to go on watching.'], ['riselight-ios; api=2', 403, 'Update RiseLight to go on watching.']])('ends the asking of an old client ("%s") after 30 tries a day, each phone for itself', async (client, status, words) => {
    limit(ours)
    const ask = async (device: Device, as = client) => (await call(mediaToken, '/media-token', device, { purpose: 'video' }, as))
    for (let tries = 0; tries < 30; tries++) {
      // Not what is being tried here.
      if (tries % 20 === 19) await pool.query("delete from api_rate_limits where key like 'media:%'")
      expect((await ask(stranger.owner)).status).toBe(426)
    }
    for (let more = 0; more < 3; more++) expect(await ask(stranger.owner)).toMatchObject({ status, body: { error: words } })
    expect((await ask(stranger.sitter)).status).toBe(426)
    // Reloaded, it goes on at once.
    expect((await ask(stranger.owner, WEB)).body).toMatchObject({ homeOnly: true })
  }, 30_000)

  it('never ends it for a family set up by hand, or an approved one', async () => {
    limit(friend)
    for (let tries = 0; tries < 35; tries++) {
      if (tries % 20 === 19) await pool.query("delete from api_rate_limits where key like 'media:%'")
      for (const { owner, ipad } of [ours, friend]) for (const device of [owner, ipad]) expect((await call(mediaToken, '/media-token', device, {}, 'riselight-web; api=2')).status).toBe(200)
    }
  }, 30_000)

  it('logs how many of the listed families there are, never which, and loudly if one is not there', async () => {
    limit(ours, friend)
    expect(await describeLiveKitRule()).toEqual({ text: 'LiveKit is limited to 2 approved families', warn: false })
    vi.stubEnv('LIVEKIT_HOUSEHOLDS', `${friend.id} ${theirs} nonsense`)
    expect(await describeLiveKitRule()).toEqual({
      text: 'LiveKit is limited to 2 approved families. WRONG ID: 1 of the 3 listed in LIVEKIT_HOUSEHOLDS and CONNECTION_HOUSEHOLDS are no family here. WRONG ENTRY: 1 in LIVEKIT_HOUSEHOLDS are not IDs', warn: true
    })
    const said = { log: vi.spyOn(console, 'log').mockImplementation(() => undefined), error: vi.mocked(console.error) }
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({}))
    await runScheduled(new Date('2027-01-02T14:00:10Z'))
    expect(said.error.mock.calls).toEqual([[expect.stringContaining('WRONG ID: 1 of the 3')]])
    await runScheduled(new Date('2027-01-02T14:05:10Z'))
    expect(said.error).toHaveBeenCalledTimes(1)
    limit(ours)
    await runScheduled(new Date('2027-01-02T15:00:10Z'))
    expect(said.log).not.toHaveBeenCalled()
    await runScheduled(new Date('2027-01-02T09:00:10Z'))
    expect(said.log).toHaveBeenCalledWith('LiveKit is limited to 1 approved families')
  })

  const called = (): { action: string; nursery: string; devices?: string[] }[] => vi.mocked(fetch).mock.calls.map(([address, { headers }]: any) => {
    const [, nursery, action] = /nurseries\/([^/]+)\/?(.*)$/.exec(String(address))!
    return { nursery: nursery!, action: action!, devices: JSON.parse(Buffer.from(headers.authorization.slice(7).split('.')[0], 'base64url').toString()).devices }
  })

  it('calls the iPad back to LiveKit when a phone says that it had none, whatever the lists say by then', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({}))
    // The setting was taken away, and this family is in no list.
    vi.stubEnv('LIVEKIT_HOUSEHOLDS', '')
    expect((await call(mediaToken, '/media-token', stranger.owner, {})).body).toMatchObject({ token: expect.any(String) })
    expect(fetch).not.toHaveBeenCalled()
    expect((await call(mediaToken, '/media-token', stranger.owner, { wasHomeOnly: true })).body).toMatchObject({ token: expect.any(String) })
    expect(called()).toMatchObject([{ nursery: stranger.room, action: 'wake' }])
    limit(ours)
    vi.mocked(fetch).mockClear()
    expect((await call(mediaToken, '/media-token', stranger.owner, { wasHomeOnly: true })).body).toMatchObject({ homeOnly: true })
    expect(fetch).not.toHaveBeenCalled()
  })

  it('tells the connection service every hour who may watch, for free families that use it too', async () => {
    await pool.query('truncate households cascade')
    ;[ours, friend, stranger] = [await family(), await family(), await family()]
    vi.stubEnv('CONNECTION_HOUSEHOLDS', ours.id)
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({}))
    const told = async () => { vi.mocked(fetch).mockClear(); await sendAccess(); return called().map(({ nursery }) => nursery).sort() }
    expect(await told()).toEqual([ours.room])
    limit(ours)
    expect(await told()).toEqual([ours.room, friend.room, stranger.room].sort())
    await pool.query(`update devices set revoked_at = now() where id = $1`, [stranger.sitter.id])
    await told()
    expect(called().find(({ nursery }) => nursery === stranger.room)!.devices!.sort()).toEqual([stranger.ipad.id, stranger.owner.id].sort())
    await pool.query(`update devices set created_at = now() - interval '40 days', last_seen_at = now() - interval '31 days' where household_id = $1`, [friend.id])
    expect(await told()).toEqual([ours.room, stranger.room].sort())
  })

  it('has nothing to give where the connection service isn’t set up, rather than a token', async () => {
    limit(ours)
    vi.stubEnv('CONNECTION_SERVICE_URL', '')
    const { status, text } = await call(mediaToken, '/media-token', stranger.owner, { purpose: 'video' })
    expect(status).toBe(503)
    expect(text).not.toMatch(/eyJ/)
  })

  it('changes nothing for the family that was set up by hand, whatever the setting says', async () => {
    const answers = async () => {
      const given = []
      for (const device of [ours.ipad, ours.owner, ours.sitter]) for (const client of [WEB, APP, 'riselight-web; api=2', 'riselight-ios; api=2']) {
        for (const purpose of ['audio', 'video', ...(device === ours.ipad ? [] : ['talk'])]) {
          const { status, body } = await call(mediaToken, '/media-token', device, { purpose }, client)
          expect(status).toBe(200)
          given.push({ ...body, token: claimsOf(body.token) })
        }
        const ticket = await call(connectionTicket, '/connection-ticket', device, { fingerprint }, client)
        given.push(Object.keys(ticket.body).sort(), ticket.body.enabled)
      }
      given.push((await call(nurseries, '/nurseries', ours.owner)).body.nurseries.map(({ lastSeenAt: _seen, ...rest }: Record<string, unknown>) => rest))
      return given
    }
    const today = await answers()
    for (const setting of [ours.id, `${friend.id}`, 'misspelled', '', ours.id.toUpperCase(), `${ours.id}x ${friend.id}`]) {
      vi.stubEnv('LIVEKIT_HOUSEHOLDS', setting)
      expect(await answers()).toEqual(today)
    }
  }, 60_000)

  it('keeps the monitor of an approved family going if it was forgotten in the old list, and the other way round', async () => {
    limit(ours)
    vi.stubEnv('CONNECTION_HOUSEHOLDS', '')
    const token = async (device: Device) => (await call(mediaToken, '/media-token', device, { purpose: 'video' })).body
    expect(await token(ours.owner)).toMatchObject({ token: expect.any(String), direct: true })
    expect(await token(ours.ipad)).toMatchObject({ token: expect.any(String), direct: true, idle: true })
    limit(friend)
    vi.stubEnv('CONNECTION_HOUSEHOLDS', ours.id)
    expect(await token(ours.owner)).toMatchObject({ token: expect.any(String), direct: true })
  })

  it('lets a family in as soon as it is approved, without anything else to set', async () => {
    limit(ours)
    expect((await call(mediaToken, '/media-token', friend.owner, {})).body).toMatchObject({ homeOnly: true })
    limit(ours, friend)
    expect((await call(mediaToken, '/media-token', friend.owner, {}, APP)).body).toMatchObject({ token: expect.any(String), direct: true, directInApp: true })
    expect((await call(mediaToken, '/media-token', friend.ipad, {})).body).toMatchObject({ token: expect.any(String), direct: true, idle: true })
  })

  it('ends what such a family still has open in LiveKit within the hour, and nothing of anyone else', async () => {
    for (const { roomName, ipad, owner } of [ours, friend, stranger]) liveKit.rooms.set(roomName, [[`${ipad.id}:video`, 'monitor'], [`${owner.id}:video`, 'owner']])
    const hourly = new Date('2026-06-01T11:02:00Z')
    expect(await expireSitters(hourly)).toEqual({ expired: 0, closed: 0 })
    limit(ours, friend)
    expect(await expireSitters(hourly)).toEqual({ expired: 0, closed: 1 })
    expect(liveKit.deleteRoom.mock.calls).toEqual([[stranger.roomName]])
    // What LiveKit renewed for them is for a room that is no longer theirs.
    expect((await one('select room_name from monitors where id = $1', [stranger.room])).room_name).not.toBe(stranger.roomName)
    expect((await one('select room_name from monitors where id = $1', [ours.room])).room_name).toBe(ours.roomName)
  })
})
