// Signing in end to end: the handlers against a real Postgres, with Google and
// Apple played by a local signing key. Runs only when MONITOR_TEST_DATABASE_URL
// points at a disposable database.
import { randomUUID } from 'node:crypto'
import { exportJWK, exportPKCS8, exportSPKI, generateKeyPair, importSPKI, jwtVerify, SignJWT } from 'jose'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const liveKit = vi.hoisted(() => ({
  deleteRoom: vi.fn(async (_room: string) => undefined),
  listRooms: vi.fn(async () => []),
  listParticipants: vi.fn(async () => []),
  removeParticipant: vi.fn(async (_room: string, _identity: string) => undefined)
}))
vi.mock('livekit-server-sdk', async original => ({
  ...await original<typeof import('livekit-server-sdk')>(),
  RoomServiceClient: class { constructor() { Object.assign(this, liveKit) } }
}))

import { useQueryForTests } from '../netlify/functions/_lib/db'
import { credentialHash } from '../netlify/functions/_lib/server'
import type { MemberRole } from '../netlify/functions/_lib/permissions'
import account from '../netlify/functions/account'
import familyDevices from '../netlify/functions/family-devices'
import { runScheduled } from '../netlify/functions/expire-sitters'
import nurseries from '../netlify/functions/nurseries'
import callback from '../netlify/functions/sign-in-callback'
import finish from '../netlify/functions/sign-in-finish'
import start from '../netlify/functions/sign-in-start'
import { migrate } from '../scripts/lib/migrations.mjs'
import type { SignInProvider } from '../types/monitor'
import { randomSecret } from '../utils/monitorSecurity'

const url = process.env.MONITOR_TEST_DATABASE_URL
const schema = `sign_in_${randomUUID().replace(/-/g, '')}`
const SITE = 'https://riselight.test'
let pool: pg.Pool

interface Device { deviceId: string; secret: string }
interface Person extends Device { memberId: string }
interface Family { householdId: string; monitorId: string; room: string; nursery: Device }

const sql = async <T = Record<string, any>>(text: string, params: unknown[] = []): Promise<T[]> => (await pool.query(text, params)).rows as T[]
const addDevice = async (family: Pick<Family, 'householdId' | 'monitorId'>, memberId: string | null, name = 'Phone'): Promise<Device> => {
  const secret = randomSecret()
  const [{ id }] = await sql(
    `insert into devices (household_id, monitor_id, member_id, display_name, kind, credential_hash) values ($1, $2, $3, $4, $5, $6) returning id`,
    [family.householdId, family.monitorId, memberId, name, memberId ? 'member' : 'nursery', credentialHash(secret)])
  return { deviceId: id, secret }
}
const newFamily = async (): Promise<Family> => {
  const [{ id: householdId }] = await sql('insert into households default values returning id')
  const [{ id: monitorId, room_name: room }] = await sql(
    'insert into monitors (household_id, room_name, display_name) values ($1, new_monitor_room_name(), $2) returning id, room_name', [householdId, 'Nursery'])
  return { householdId, monitorId, room, nursery: await addDevice({ householdId, monitorId }, null) }
}
const addPerson = async (family: Family, role: MemberRole, name: string = role, deviceName = `${name}'s phone`): Promise<Person> => {
  const [{ id }] = await sql('insert into members (household_id, display_name, access_role) values ($1, $2, $3) returning id', [family.householdId, name, role])
  return { memberId: id, ...await addDevice(family, id, deviceName) }
}

const context = { ip: '10.0.0.1' } as never
const call = async (handler: (request: Request, context: never) => Promise<Response>, path: string, device?: Device | null, body?: unknown) => {
  const response = await handler(new Request(`${SITE}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    body: body === undefined ? undefined : JSON.stringify(body),
    headers: { 'content-type': 'application/json', ...(device && { authorization: `Device ${device.deviceId}.${device.secret}` }) }
  }), context)
  return { status: response.status, body: await response.json() as any }
}

// The provider -------------------------------------------------------------------

let signingKey: CryptoKey
let publicJwk: Record<string, unknown>
let applePublicKey: string
/** What the provider's ID token says, over what it should. */
let lies: Record<string, unknown> = {}
let tokenRequests: URLSearchParams[] = []
let tokenAnswer: (() => Response) | null = null
let subject = ''
let nonce = ''

const ISSUER = { google: 'https://accounts.google.com', apple: 'https://appleid.apple.com' }
const CLIENT = { google: 'google-client', apple: 'apple-client' }
const provider = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const target = String(input instanceof Request ? input.url : input)
  if (/oauth2\/v3\/certs$|auth\/keys$/.test(target)) return Response.json({ keys: [publicJwk] })
  const name = target === 'https://oauth2.googleapis.com/token' ? 'google' : target === 'https://appleid.apple.com/auth/token' ? 'apple' : null
  if (!name) throw new Error(`Unexpected request to ${target}`)
  tokenRequests.push(new URLSearchParams(String(init?.body)))
  if (tokenAnswer) return tokenAnswer()
  const now = Math.floor(Date.now() / 1000)
  return Response.json({ id_token: await new SignJWT({ iss: ISSUER[name], aud: CLIENT[name], sub: subject, nonce, iat: now, exp: now + 600, ...lies })
    .setProtectedHeader({ alg: 'RS256', kid: 'test' }).sign(signingKey) })
}

const begin = async (name: SignInProvider = 'google', device: Device | null = null, extra: Record<string, unknown> = {}) => {
  const deviceSecret = randomSecret()
  const answer = await call(start, '/account-sign-in', device, { provider: name, deviceSecret, notListed: true, ...extra })
  return { deviceSecret, answer, sentTo: answer.body.url ? new URL(answer.body.url) : null }
}
const comeBack = async (name: string, params: Record<string, string>) => {
  const response = await callback(new Request(`${SITE}/sign-in/callback/${name}?${new URLSearchParams(params)}`), context)
  expect(response.status).toBe(303)
  const to = new URL(response.headers.get('location')!)
  expect(to.origin + to.pathname + to.search).toBe(`${SITE}/sign-in/`)
  return Object.fromEntries(new URLSearchParams(to.hash.slice(1))) as { c?: string; e?: string }
}
/** Signs in with the provider as `who`, up to having come back. */
const prove = async (who: string, device: Device | null = null, name: SignInProvider = 'google') => {
  const { deviceSecret, sentTo } = await begin(name, device)
  subject = who
  nonce = sentTo!.searchParams.get('nonce')!
  const state = sentTo!.searchParams.get('state')!
  return { deviceSecret, state, completion: (await comeBack(name, { state, code: 'code' })).c! }
}
const connect = async (device: Device, who: string, extra: Record<string, unknown> = {}, name: SignInProvider = 'google') => {
  const { deviceSecret, completion } = await prove(who, device, name)
  return { deviceSecret, completion, ...await call(finish, '/account-sign-in/finish', device, { deviceSecret, completion, ...extra }) }
}
const signIn = async (who: string, extra: Record<string, unknown> = {}, name: SignInProvider = 'google') => {
  const { deviceSecret, completion } = await prove(who, null, name)
  return call(finish, '/account-sign-in/finish', null, { deviceSecret, completion, deviceName: 'New phone', ...extra })
}
const watches = async (device: Device) => (await call(nurseries, '/nurseries', device)).status === 200

describe.skipIf(!url)('signing in, through the handlers', () => {
  beforeAll(async () => {
    const rsa = await generateKeyPair('RS256', { extractable: true })
    signingKey = rsa.privateKey
    publicJwk = { ...await exportJWK(rsa.publicKey), kid: 'test', alg: 'RS256', use: 'sig' }
    const ec = await generateKeyPair('ES256', { extractable: true })
    applePublicKey = await exportSPKI(ec.publicKey)
    Object.assign(process.env, {
      CREDENTIAL_PEPPER: 'integration-test-pepper-with-enough-entropy',
      LIVEKIT_URL: 'wss://riselight-test.livekit.cloud', LIVEKIT_API_KEY: 'test-key', LIVEKIT_API_SECRET: 'test-secret-that-is-long-enough-for-hmac'
    })
    const settings = {
      URL: SITE, GOOGLE_CLIENT_ID: CLIENT.google, GOOGLE_CLIENT_SECRET: 'google-secret',
      APPLE_SERVICES_ID: CLIENT.apple, APPLE_TEAM_ID: 'TEAM', APPLE_KEY_ID: 'KEY',
      // Pasted in one line, as a settings page may leave it.
      APPLE_PRIVATE_KEY: (await exportPKCS8(ec.privateKey)).replace(/\n/g, '\\n')
    }
    for (const [name, value] of Object.entries(settings)) vi.stubEnv(name, value)
    vi.stubGlobal('fetch', provider)

    const admin = new pg.Client({ connectionString: url })
    await admin.connect()
    await admin.query(`create schema ${schema}`)
    await admin.query(`set search_path to ${schema}`)
    await migrate(admin)
    await admin.end()
    pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}`, max: 8 })
    useQueryForTests(async (text, params) => (await pool.query(text, params)).rows, async statements => {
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
  })
  afterAll(async () => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    useQueryForTests(null)
    await pool?.query(`drop schema ${schema} cascade`)
    await pool?.end()
  })
  beforeEach(async () => {
    vi.clearAllMocks()
    lies = {}
    tokenRequests = []
    tokenAnswer = null
    await sql('delete from api_rate_limits')
  })
  afterEach(() => vi.restoreAllMocks())

  describe('which buttons there are', () => {
    const offered = async (site = SITE) =>
      (await (await start(new Request(`${site}/account-sign-in`), context)).json() as { providers: string[] }).providers

    it('shows a provider only when all its settings exist, and none on a deploy preview', async () => {
      expect(await offered()).toEqual(['google', 'apple'])
      expect(await offered('https://deploy-preview-1--riselight.test')).toEqual([])
      const key = process.env.APPLE_PRIVATE_KEY!
      vi.stubEnv('APPLE_PRIVATE_KEY', '')
      try {
        expect(await offered()).toEqual(['google'])
        expect((await begin('apple')).answer.status).toBe(404)
        expect(await comeBack('apple', { state: randomSecret(), code: 'code' })).toEqual({ e: 'failed' })
      } finally {
        vi.stubEnv('APPLE_PRIVATE_KEY', key)
      }
    })
  })

  describe('at the provider', () => {
    it('asks Google for no address, and proves to it that we began this', async () => {
      const { sentTo } = await begin()
      const params = Object.fromEntries(sentTo!.searchParams)
      expect(sentTo!.origin).toBe('https://accounts.google.com')
      expect(params).toMatchObject({ client_id: CLIENT.google, redirect_uri: `${SITE}/sign-in/callback/google`, response_type: 'code', scope: 'openid', code_challenge_method: 'S256' })
      subject = 'pkce'
      nonce = params.nonce
      expect(await comeBack('google', { state: params.state, code: 'the-code' })).toEqual({ c: expect.any(String) })
      const [sent] = tokenRequests
      expect(Object.fromEntries(sent)).toMatchObject({ code: 'the-code', client_secret: 'google-secret', redirect_uri: params.redirect_uri })
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(sent.get('code_verifier')!))
      expect(Buffer.from(digest).toString('base64url')).toBe(params.code_challenge)
    })

    it('signs in to Apple with a short-lived secret from our key, and asks for no name or address', async () => {
      const { sentTo } = await begin('apple')
      expect(sentTo!.searchParams.has('scope')).toBe(false)
      expect(sentTo!.searchParams.get('response_mode')).toBe('query')
      subject = 'apple-person'
      nonce = sentTo!.searchParams.get('nonce')!
      expect(await comeBack('apple', { state: sentTo!.searchParams.get('state')!, code: 'code' })).toEqual({ c: expect.any(String) })
      const { payload, protectedHeader } = await jwtVerify(tokenRequests[0].get('client_secret')!, await importSPKI(applePublicKey, 'ES256'))
      expect(protectedHeader).toMatchObject({ alg: 'ES256', kid: 'KEY' })
      expect(payload).toMatchObject({ iss: 'TEAM', sub: CLIENT.apple, aud: 'https://appleid.apple.com' })
      expect(payload.exp! - payload.iat!).toBe(300)
    })

    it('refuses an answer that is not meant for this sign-in, and logs nothing of it', async () => {
      const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      for (const lie of [{ nonce: 'another' }, { aud: 'another-app' }, { iss: 'https://evil.test' }, { exp: 1 }, { sub: '' }]) {
        lies = lie
        const { sentTo } = await begin()
        subject = 'secret-subject'
        nonce = sentTo!.searchParams.get('nonce')!
        const state = sentTo!.searchParams.get('state')!
        expect(await comeBack('google', { state, code: 'secret-code' }), JSON.stringify(lie)).toEqual({ e: 'failed' })
      }
      lies = {}
      tokenAnswer = () => new Response('secret-body', { status: 400 })
      const { sentTo } = await begin()
      expect(await comeBack('google', { state: sentTo!.searchParams.get('state')!, code: 'secret-code' })).toEqual({ e: 'failed' })
      expect(errors).toHaveBeenCalledTimes(6)
      expect(JSON.stringify(errors.mock.calls)).not.toMatch(/secret-/)
      expect(await sql("select 1 from account_sign_ins where subject = 'secret-subject'")).toEqual([])
    })

    it('says when it was cancelled, ran out, or comes back twice', async () => {
      expect(await comeBack('google', { error: 'access_denied', state: 'x' })).toEqual({ e: 'cancelled' })
      expect(await comeBack('apple', { error: 'user_cancelled_authorize' })).toEqual({ e: 'cancelled' })
      expect(await comeBack('google', { state: randomSecret(), code: 'code' })).toEqual({ e: 'expired' })
      expect(await comeBack('github', { state: randomSecret(), code: 'code' })).toEqual({ e: 'failed' })
      const { state } = await prove('twice')
      expect(await comeBack('google', { state, code: 'code' })).toEqual({ e: 'expired' })
    })

    it('keeps no secret readable, only hashes', async () => {
      const { deviceSecret, state, completion } = await prove('hashes')
      const [row] = await sql("select * from account_sign_ins where subject = 'hashes'")
      for (const secret of [deviceSecret, state, completion]) expect(JSON.stringify(row)).not.toContain(secret)
    })
  })

  describe('linking a device', () => {
    it('links a new device to a connected person, who can watch at once', async () => {
      const family = await newFamily()
      const owner = await addPerson(family, 'owner', 'Sam')
      expect((await connect(owner, 'link-owner')).body).toEqual({ status: 'connected' })
      const { body } = await signIn('link-owner')
      expect(body).toMatchObject({ status: 'signed_in', memberName: 'Sam', credential: { role: 'owner', householdId: family.householdId, monitorId: family.monitorId, displayName: 'New phone' } })
      expect(await watches(body.credential)).toBe(true)
      expect(liveKit.deleteRoom).not.toHaveBeenCalled()
    })

    it('gives somebody unknown nothing', async () => {
      expect((await signIn('nobody')).body).toEqual({ status: 'no_family' })
      expect(await sql("select 1 from account_identities where subject = 'nobody'")).toEqual([])
    })

    it('asks which family, where there are two', async () => {
      const [one, two] = [await newFamily(), await newFamily()]
      await connect(await addPerson(one, 'owner'), 'two-families')
      await connect(await addPerson(two, 'caregiver'), 'two-families')
      const { deviceSecret, completion } = await prove('two-families')
      const ask = (extra = {}) => call(finish, '/account-sign-in/finish', null, { deviceSecret, completion, deviceName: 'New phone', ...extra })
      const { body } = await ask()
      expect(body.status).toBe('choose_family')
      expect(body.families.map((family: any) => family.householdId)).toEqual([one.householdId, two.householdId])
      expect((await ask({ householdId: two.householdId })).body.credential).toMatchObject({ householdId: two.householdId, role: 'viewer' })
    })

    it('gives a sent sign-in link’s sender nothing, and whoever opened it nothing either', async () => {
      const family = await newFamily()
      await connect(await addPerson(family, 'owner'), 'victim')
      const sent = await prove('victim')
      const finishWith = (deviceSecret: string, completion: string) =>
        call(finish, '/account-sign-in/finish', null, { deviceSecret, completion, deviceName: 'Phone' })
      // The sender has the secret and the state, but not what the browser got.
      expect((await finishWith(sent.deviceSecret, randomSecret())).status).toBe(410)
      expect((await finishWith(sent.deviceSecret, sent.state)).status).toBe(410)
      expect((await finishWith(randomSecret(), sent.completion)).body).toMatchObject({ reason: 'expired' })
    })

    it('never makes a nursery or a babysitter sign in', async () => {
      const family = await newFamily()
      const sitter = await addPerson(family, 'sitter')
      expect((await begin('google', family.nursery)).answer.status).toBe(403)
      expect((await begin('google', sitter)).answer.status).toBe(403)
    })
  })

  describe('connecting the phone with the most access first', () => {
    const startOn = async (device: Device, notListed?: boolean) =>
      (await begin('google', device, { notListed })).answer.body

    it('names who has more access, before going to Google, and goes on if that is somebody else', async () => {
      const family = await newFamily()
      const owner = await addPerson(family, 'owner', 'Sam', "Sam's iPhone")
      const admin = await addPerson(family, 'admin', 'Alex')
      const caregiver = await addPerson(family, 'caregiver', 'Laptop')
      // An admin may see devices, so they are told which one.
      expect(await startOn(admin)).toEqual({ status: 'start_elsewhere', people: [{ name: 'Sam', accessRole: 'owner', deviceNames: ["Sam's iPhone"] }] })
      // A caregiver sees names only, as everywhere else.
      expect(await startOn(caregiver)).toEqual({ status: 'start_elsewhere', people: [{ name: 'Sam', accessRole: 'owner' }, { name: 'Alex', accessRole: 'admin' }] })
      expect((await startOn(caregiver, true)).status).toBe('started')
      expect((await startOn(owner)).status).toBe('started')
    })

    it('counts rooms too, and leaves out who is connected or a babysitter', async () => {
      const family = await newFamily()
      const [{ id: second }] = await sql("insert into monitors (household_id, room_name, display_name) values ($1, new_monitor_room_name(), 'Second') returning id", [family.householdId])
      const owner = await addPerson(family, 'owner', 'Sam')
      await connect(owner, 'rooms-owner')
      await addPerson(family, 'sitter')
      const wide = await addPerson(family, 'caregiver', 'Both rooms')
      const narrow = await addPerson(family, 'caregiver', 'One room')
      await sql('insert into member_nurseries (member_id, monitor_id) values ($1, $2)', [narrow.memberId, second])
      expect(await startOn(narrow)).toEqual({ status: 'start_elsewhere', people: [{ name: 'Both rooms', accessRole: 'caregiver' }] })
      expect((await startOn(wide)).status).toBe('started')
    })

    it('then lets the other device join, after asking', async () => {
      const family = await newFamily()
      const owner = await addPerson(family, 'owner', 'Sam')
      const laptop = await addPerson(family, 'caregiver', 'Laptop')
      await connect(owner, 'merge')
      const { body, deviceSecret, completion } = await connect(laptop, 'merge')
      expect(body).toMatchObject({ status: 'confirm_merge', from: { name: 'Laptop', accessRole: 'caregiver' }, into: { memberId: owner.memberId, name: 'Sam', accessRole: 'owner' } })
      expect((await call(finish, '/account-sign-in/finish', laptop, { deviceSecret, completion, confirmMemberId: owner.memberId })).body)
        .toMatchObject({ status: 'merged', name: 'Sam', role: 'owner' })
    })

    it('has a way out for whoever still began with the wrong one, without signing in again', async () => {
      const family = await newFamily()
      const owner = await addPerson(family, 'owner', 'Sam')
      const laptop = await addPerson(family, 'caregiver', 'Laptop')
      await connect(laptop, 'wrong-order')
      const { status, body, deviceSecret, completion } = await connect(owner, 'wrong-order')
      expect(status).toBe(409)
      expect(body).toMatchObject({ reason: 'connected_with_less', entry: { memberId: laptop.memberId, name: 'Laptop', accessRole: 'caregiver', canDisconnect: true } })
      expect((await call(account, '/account', owner, { action: 'disconnect', memberId: laptop.memberId })).status).toBe(200)
      expect((await call(finish, '/account-sign-in/finish', owner, { deviceSecret, completion })).body).toEqual({ status: 'connected' })
      expect(await watches(laptop)).toBe(true)
    })
  })

  describe('the account of a linked device', () => {
    it('says what is connected and since when, and can be disconnected without losing a device', async () => {
      const family = await newFamily()
      const owner = await addPerson(family, 'owner')
      const devices = [{ id: owner.deviceId, displayName: "owner's phone", lastSeenAt: expect.any(String), current: true }]
      expect((await call(account, '/account', owner)).body).toEqual({ providers: ['google', 'apple'], connected: null, devices })
      await connect(owner, 'state')
      const { body } = await call(account, '/account', owner)
      expect(body).toEqual({ connected: { provider: 'google', since: expect.any(String) }, providers: ['google', 'apple'], devices })
      expect((await call(account, '/account', owner, { action: 'disconnect' })).status).toBe(200)
      expect((await call(account, '/account', owner, { action: 'disconnect' })).body).toMatchObject({ reason: 'not_connected' })
      expect(await watches(owner)).toBe(true)
      expect((await signIn('state')).body).toEqual({ status: 'no_family' })
    })

    it('signs out this device only, and drops nobody else', async () => {
      const family = await newFamily()
      const owner = await addPerson(family, 'owner')
      await connect(owner, 'sign-out')
      const { body: { credential } } = await signIn('sign-out')
      expect((await call(account, '/account', credential, { action: 'sign_out' })).status).toBe(200)
      expect(await watches(credential)).toBe(false)
      expect(await watches(owner)).toBe(true)
      expect(liveKit.deleteRoom).not.toHaveBeenCalled()
      expect(liveKit.removeParticipant.mock.calls.sort()).toEqual(
        ['', ':audio', ':video'].map(purpose => [family.room, `${credential.deviceId}${purpose}`]))
      expect((await call(account, '/account', family.nursery, { action: 'sign_out' })).status).toBe(403)
      expect(await watches(family.nursery)).toBe(true)
    })

    it('signs out even when LiveKit does not answer', async () => {
      const owner = await addPerson(await newFamily(), 'owner')
      liveKit.removeParticipant.mockRejectedValue(new Error('down'))
      expect((await call(account, '/account', owner, { action: 'sign_out' })).status).toBe(200)
      liveKit.removeParticipant.mockResolvedValue(undefined)
      expect(await watches(owner)).toBe(false)
    })

    it('deletes the account with its last family, and says when another still uses it', async () => {
      const people = [await addPerson(await newFamily(), 'owner'), await addPerson(await newFamily(), 'owner')]
      for (const person of people) await connect(person, 'delete-me')
      const disconnect = async (person: Device) => (await call(account, '/account', person, { action: 'disconnect' })).body
      expect(await disconnect(people[0])).toEqual({ done: true, accountDeleted: false })
      expect(await disconnect(people[1])).toEqual({ done: true, accountDeleted: true })
      for (const person of people) expect(await watches(person)).toBe(true)
      expect(await sql("select 1 from account_identities where subject = 'delete-me'")).toEqual([])
    })
  })

  describe('sign-ins somebody never finished', () => {
    const left = async (who: string) => (await sql('select 1 from account_sign_ins where subject = $1', [who])).length
    const revoke = (by: Device, path: string) => familyDevices(new Request(`${SITE}/family-devices${path}`, {
      method: 'DELETE', headers: { authorization: `Device ${by.deviceId}.${by.secret}` }
    }), context)

    it('go with the account, on this phone and elsewhere, and nobody else’s do', async () => {
      const owner = await addPerson(await newFamily(), 'owner')
      await connect(owner, 'leftover')
      await prove('leftover')
      await prove('leftover', owner)
      await prove('somebody-else')
      expect(await left('leftover')).toBe(2)
      expect((await call(account, '/account', owner, { action: 'disconnect' })).body).toEqual({ done: true, accountDeleted: true })
      expect(await left('leftover')).toBe(0)
      expect(await left('somebody-else')).toBe(1)
    })

    it('go however else the account is disconnected', async () => {
      const family = await newFamily()
      const owner = await addPerson(family, 'owner')
      const ways: Record<string, (person: Person) => Promise<{ status: number }>> = {
        'lost phone': person => revoke(owner, `/${person.deviceId}`),
        'removed person': person => revoke(owner, `?member=${person.memberId}`),
        'on no phone': async person => {
          expect((await revoke(owner, `/${person.deviceId}?keep=1`)).status).toBe(200)
          expect(await left('on no phone')).toBe(1)
          return revoke(owner, `/${person.memberId}`)
        },
        undone: async () => {
          const { body } = await call(nurseries, '/nurseries', owner)
          return call(account, '/account', owner, { action: 'undo', connectionId: body.newConnections.find((item: any) => item.memberName === 'undone').id })
        }
      }
      for (const [who, disconnect] of Object.entries(ways)) {
        const person = await addPerson(family, 'caregiver', who)
        await connect(person, who)
        await prove(who)
        expect((await disconnect(person)).status, who).toBe(200)
        expect(await left(who), who).toBe(0)
      }
    })

    it('stay when nothing was disconnected, or another family still uses the account', async () => {
      const family = await newFamily()
      const [owner, caregiver] = [await addPerson(family, 'owner'), await addPerson(family, 'caregiver')]
      const elsewhere = await addPerson(await newFamily(), 'owner')
      for (const person of [owner, elsewhere]) await connect(person, 'shared-leftover')
      await prove('shared-leftover')
      expect((await call(account, '/account', caregiver, { action: 'disconnect', memberId: owner.memberId })).status).toBe(403)
      expect(await left('shared-leftover')).toBe(1)
      expect((await call(account, '/account', owner, { action: 'disconnect' })).body).toMatchObject({ accountDeleted: false })
      expect(await left('shared-leftover')).toBe(1)
      expect((await call(account, '/account', elsewhere, { action: 'disconnect' })).body).toMatchObject({ accountDeleted: true })
      expect(await left('shared-leftover')).toBe(0)
    })
  })

  describe('the family’s list of phones', () => {
    const listOn = async (device: Device) => (await call(familyDevices, '/family-devices', device)).body.devices as any[]
    const remove = async (device: Device, id: string, query = '') => {
      const response = await familyDevices(new Request(`${SITE}/family-devices/${id}${query}`, {
        method: 'DELETE', headers: { authorization: `Device ${device.deviceId}.${device.secret}` }
      }), context)
      return { status: response.status, body: await response.json() as any }
    }

    it('ends every way back with the button there is today, also on the nursery device', async () => {
      const family = await newFamily()
      const owner = await addPerson(family, 'owner')
      for (const by of [owner, family.nursery]) {
        const person = await addPerson(family, 'caregiver')
        await connect(person, `button-${by.deviceId}`)
        const { body: { credential } } = await signIn(`button-${by.deviceId}`)
        expect((await remove(by, credential.deviceId)).body).toEqual({ revoked: true, disconnected: true })
        expect(await watches(credential)).toBe(false)
        expect(await watches(person)).toBe(true)
        expect((await signIn(`button-${by.deviceId}`)).body).toEqual({ status: 'no_family' })
      }
    })

    it('shows somebody who is on no phone but can sign in, and takes that away too', async () => {
      const family = await newFamily()
      const owner = await addPerson(family, 'owner')
      for (const by of [owner, family.nursery]) {
        const person = await addPerson(family, 'caregiver', 'Nana')
        await connect(person, `away-${by.deviceId}`)
        expect((await listOn(by)).find(item => item.id === person.deviceId)).toMatchObject({ signsInWith: 'google', memberName: 'Nana' })
        expect((await remove(owner, person.deviceId, '?keep=1')).status).toBe(200)
        expect((await listOn(by)).filter(item => item.memberId === person.memberId))
          .toEqual([expect.objectContaining({ id: person.memberId, noDevice: true, signsInWith: 'google', canRevoke: true, online: false })])
        expect((await remove(by, person.memberId)).status).toBe(200)
        expect((await listOn(by)).some(item => item.memberId === person.memberId)).toBe(false)
        expect((await signIn(`away-${by.deviceId}`)).body).toEqual({ status: 'no_family' })
      }
    })

    it('lets a caregiver report their own lost phone, and nobody else’s', async () => {
      const family = await newFamily()
      const owner = await addPerson(family, 'owner')
      const caregiver = await addPerson(family, 'caregiver')
      await connect(caregiver, 'own-lost')
      const { body: { credential } } = await signIn('own-lost')
      expect((await call(account, '/account', caregiver)).body.devices).toHaveLength(2)
      expect((await remove(caregiver, owner.deviceId)).status).toBe(403)
      expect((await remove(caregiver, credential.deviceId)).status).toBe(200)
      expect(await watches(credential)).toBe(false)
      expect((await call(familyDevices, '/family-devices', caregiver)).status).toBe(403)
    })
  })

  describe('the notice that an account was connected', () => {
    const noticesOn = async (device: Device) => (await call(nurseries, '/nurseries', device)).body.newConnections

    it('reaches the person on every device, and who manages them, but nobody else', async () => {
      const family = await newFamily()
      const owner = await addPerson(family, 'owner', 'Sam')
      const admin = await addPerson(family, 'admin', 'Alex')
      const other = await addPerson(family, 'caregiver', 'Nana')
      const tablet = await addDevice(family, admin.memberId)
      expect(await noticesOn(admin)).toBeUndefined()
      await connect(admin, 'notice')
      const notice = { id: expect.any(Number), provider: 'google', at: expect.any(String), memberName: 'Alex' }
      expect(await noticesOn(admin)).toEqual([{ ...notice, you: true, here: true }])
      expect(await noticesOn(tablet)).toEqual([{ ...notice, you: true, here: false }])
      expect(await noticesOn(owner)).toEqual([{ ...notice, you: false, here: false }])
      expect(await noticesOn(other)).toBeUndefined()
      expect(await noticesOn(family.nursery)).toBeUndefined()
      await call(account, '/account', admin, { action: 'disconnect' })
      expect(await noticesOn(owner)).toBeUndefined()
    })

    it('undoes it: no account, and out with every device it let in, but no other', async () => {
      const family = await newFamily()
      const owner = await addPerson(family, 'owner')
      const tablet = await addDevice(family, owner.memberId)
      await connect(owner, 'intruder')
      const { body: { credential: intruder } } = await signIn('intruder')
      expect(await watches(intruder)).toBe(true)
      const [{ id }] = await noticesOn(tablet)
      expect((await call(account, '/account', tablet, { action: 'undo', connectionId: id })).body).toEqual({ done: true, disconnected: true })
      expect(await watches(intruder)).toBe(false)
      expect(await watches(owner)).toBe(true)
      expect(await watches(tablet)).toBe(true)
      expect(liveKit.deleteRoom).toHaveBeenCalledWith(family.room)
      expect((await signIn('intruder')).body).toEqual({ status: 'no_family' })
    })

    it('is undone by nobody who may not', async () => {
      const family = await newFamily()
      const owner = await addPerson(family, 'owner')
      const caregiver = await addPerson(family, 'caregiver')
      const stranger = await addPerson(await newFamily(), 'owner')
      await connect(owner, 'not-yours')
      const { body: { credential } } = await signIn('not-yours')
      const [{ id }] = await noticesOn(owner)
      expect((await call(account, '/account', caregiver, { action: 'undo', connectionId: id })).status).toBe(403)
      expect((await call(account, '/account', stranger, { action: 'undo', connectionId: id })).status).toBe(404)
      expect((await call(account, '/account', caregiver, { action: 'disconnect', memberId: owner.memberId })).status).toBe(403)
      expect(await watches(credential)).toBe(true)
    })

    it('never keeps the nurseries from being listed', async () => {
      const owner = await addPerson(await newFamily(), 'owner')
      vi.spyOn(console, 'error').mockImplementation(() => undefined)
      await sql('alter table family_events rename to family_events_away')
      try {
        expect(await watches(owner)).toBe(true)
      } finally {
        await sql('alter table family_events_away rename to family_events')
      }
    })
  })

  it('clears sign-ins nobody finished once a day', async () => {
    await prove('left-behind')
    await prove('under-way')
    await sql("update account_sign_ins set expires_at = now() - interval '1 minute' where subject = 'left-behind'")
    await runScheduled(new Date('2030-01-01T09:01:00Z'))
    expect(await sql("select 1 from account_sign_ins where subject = 'left-behind'")).toEqual([])
    expect(await sql("select 1 from account_sign_ins where subject = 'under-way'")).toHaveLength(1)
  })
})
