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

import { useMarksForTests } from '../netlify/functions/_lib/familyMark'
import { useQueryForTests, type Transaction } from '../netlify/functions/_lib/db'
import { credentialHash } from '../netlify/functions/_lib/server'
import type { MemberRole } from '../netlify/functions/_lib/permissions'
import { useStartForTests } from '../netlify/functions/_lib/newDevices'
import account from '../netlify/functions/account'
import familyDevices from '../netlify/functions/family-devices'
import { runScheduled } from '../netlify/functions/expire-sitters'
import familyInvites from '../netlify/functions/family-invites'
import nurseries from '../netlify/functions/nurseries'
import pairingRequests from '../netlify/functions/pairing-requests'
import pairingInvites from '../netlify/functions/pairing-invites'
import callback from '../netlify/functions/sign-in-callback'
import finish from '../netlify/functions/sign-in-finish'
import start from '../netlify/functions/sign-in-start'
import { migrate } from '../scripts/lib/migrations.mjs'
import type { SignInProvider } from '../types/monitor'
import { randomSecret } from '../utils/monitorSecurity'
import { nextAddition, nextConnection, noteConnectionSeen, noteSeen } from '../utils/newConnections'
import { fakeMarks } from './helpers/fakeMarks'

const url = process.env.MONITOR_TEST_DATABASE_URL
// Postgres on a busy CI machine: a test can take longer than the usual 5 seconds.
vi.setConfig({ testTimeout: 20_000 })
const schema = `sign_in_${randomUUID().replace(/-/g, '')}`
const SITE = 'https://riselight.test'
let pool: pg.Pool
/** What happens just before a transaction gets its locks. */
let beforeTransaction = async (): Promise<void> => undefined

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

/** What a function goes on with after its response. */
const afterwards: Promise<unknown>[] = []
const context = { ip: '10.0.0.1', waitUntil: (work: Promise<unknown>) => { afterwards.push(work) } } as never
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
  // With a query of its own, or Netlify adds the one with `state` and `code`.
  expect(to.origin + to.pathname + to.search).toBe(`${SITE}/sign-in/?back=1`)
  expect(response.headers.get('cache-control')).toBe('no-store')
  expect(response.headers.get('referrer-policy')).toBe('no-referrer')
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
const memory = () => {
  const kept = new Map<string, string>()
  return { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => { kept.set(key, value) }, removeItem: (key: string) => { kept.delete(key) } }
}
const watches = async (device: Device) => (await call(nurseries, '/nurseries', device)).status === 200

const inTransaction: Transaction = async statements => {
  await beforeTransaction()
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
}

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
    useQueryForTests(async (text, params) => (await pool.query(text, params)).rows, inTransaction)
  })
  afterAll(async () => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    useQueryForTests(null)
    await pool?.query(`drop schema ${schema} cascade`)
    await pool?.end()
  })
  beforeEach(async () => {
    useStartForTests('infinity')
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
    it('asks Google for no more than it demands, never an address, and proves to it that we began this', async () => {
      const { sentTo } = await begin()
      const params = Object.fromEntries(sentTo!.searchParams)
      expect(sentTo!.origin).toBe('https://accounts.google.com')
      expect(params).toMatchObject({ client_id: CLIENT.google, redirect_uri: `${SITE}/sign-in/callback/google`, response_type: 'code', scope: 'openid profile', code_challenge_method: 'S256' })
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
      for (const lie of [{ nonce: 'another' }, { aud: 'another-app' }, { iss: 'https://evil.test' }, { iss: 'accounts.google.com.evil.test' }, { exp: 1 }, { exp: undefined }, { sub: '' }]) {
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
      expect(errors).toHaveBeenCalledTimes(8)
      expect(JSON.stringify(errors.mock.calls)).not.toMatch(/secret-/)
      expect(await sql("select 1 from account_sign_ins where subject = 'secret-subject'")).toEqual([])
    })

    it('takes both names Google signs with, and keeps nothing else it sends', async () => {
      const owner = await addPerson(await newFamily(), 'owner')
      lies = { iss: 'accounts.google.com', name: 'Secret Name', picture: 'https://secret.test/photo', email: 'secret@example.test' }
      expect((await connect(owner, 'short-issuer')).body).toEqual({ status: 'connected' })
      await prove('short-issuer')
      const kept = await sql(`select (select jsonb_agg(to_jsonb(i)) from account_identities i where subject = 'short-issuer') as identity,
        (select jsonb_agg(to_jsonb(s)) from account_sign_ins s) as attempts, (select jsonb_agg(to_jsonb(e)) from family_events e) as events`)
      expect(JSON.stringify(kept)).not.toMatch(/Secret Name|secret\.test|secret@/)
    })

    it('takes no answer of one provider for a sign-in with the other', async () => {
      for (const [begun, answers] of [['google', 'apple'], ['apple', 'google']] as const) {
        const { sentTo } = await begin(begun)
        subject = 'mixed-up'
        nonce = sentTo!.searchParams.get('nonce')!
        const state = sentTo!.searchParams.get('state')!
        expect(await comeBack(answers, { state, code: 'code' })).toEqual({ e: 'expired' })
        expect(tokenRequests).toEqual([])
      }
      expect(await sql("select 1 from account_sign_ins where subject = 'mixed-up'")).toEqual([])
    })

    it('limits how often one address may start, come back and finish', async () => {
      const spent = (what: string, hits: number) => sql(
        'insert into api_rate_limits (key, window_started_at, hits) values ($1, now(), $2)', [`${what}:10.0.0.1`, hits])
      const { sentTo } = await begin()
      await spent('sign-in-callback', 60)
      expect(await comeBack('google', { state: sentTo!.searchParams.get('state')!, code: 'code' })).toEqual({ e: 'failed' })
      expect(tokenRequests).toEqual([])
      await spent('sign-in-finish', 60)
      expect((await call(finish, '/account-sign-in/finish', null, { deviceSecret: randomSecret(), completion: randomSecret() })).status).toBe(429)
      await sql("update api_rate_limits set hits = 30 where key = 'sign-in-start:10.0.0.1'")
      expect((await begin()).answer.status).toBe(429)
    })

    it('is worth nothing to somebody who read the address it came back to', async () => {
      const { deviceSecret, state, completion } = await prove('address-read')
      // The state was used up before the browser was sent on.
      tokenRequests = []
      expect(await comeBack('google', { state, code: 'code' })).toEqual({ e: 'expired' })
      expect(tokenRequests).toEqual([])
      // And nothing is finished without what only the first browser has.
      for (const proof of [{ deviceSecret: randomSecret(), completion }, { deviceSecret, completion: state }, { deviceSecret: state, completion }]) {
        expect((await call(finish, '/account-sign-in/finish', null, { ...proof, deviceName: 'Thief' })).status).toBe(410)
      }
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

  describe('on a phone that is new in the family', () => {
    beforeEach(() => useStartForTests('2020-01-01T00:00:00Z'))
    afterEach(() => useStartForTests('infinity'))
    const age = (device: Device, days: number) => sql('update devices set created_at = now() - make_interval(days => $2) where id = $1', [device.deviceId, days])
    const tooNew = { status: 409, body: { reason: 'too_new', until: expect.any(String) } }
    const home = async () => {
      const family = await newFamily()
      await age(family.nursery, 400)
      const owner = await addPerson(family, 'owner', 'Sam')
      const admin = await addPerson(family, 'admin', 'Alex')
      await age(owner, 300)
      await age(admin, 200)
      return { family, owner, admin }
    }

    it('connecting or disconnecting an account waits, while its person has an older phone', async () => {
      const { family, owner } = await home()
      const fresh = await addDevice(family, owner.memberId)
      expect((await begin('google', fresh)).answer).toMatchObject(tooNew)
      // Begun before it had to wait: refused at the last step too.
      useStartForTests('infinity')
      const { deviceSecret, completion } = await prove('waits-stranger', fresh)
      useStartForTests('2020-01-01T00:00:00Z')
      expect(await call(finish, '/account-sign-in/finish', fresh, { deviceSecret, completion })).toMatchObject(tooNew)
      expect(await sql("select 1 from account_identities where subject = 'waits-stranger'")).toEqual([])

      expect((await connect(owner, 'waits-owner')).body).toEqual({ status: 'connected' })
      expect(await call(account, '/account', fresh, { action: 'disconnect' })).toMatchObject(tooNew)
      await age(fresh, 8)
      expect((await call(account, '/account', fresh, { action: 'disconnect' })).status).toBe(200)

      const nana = await addPerson(family, 'caregiver', 'Nana')
      expect((await connect(nana, 'waits-nana')).body).toEqual({ status: 'connected' })
    })

    it('a phone that becomes another person’s by joining two entries starts anew', async () => {
      const { family, owner, admin } = await home()
      const old = await addPerson(family, 'caregiver', 'Uncle')
      await age(old, 350)
      await connect(owner, 'merged')
      expect((await connect(old, 'merged', { confirmMemberId: owner.memberId })).body).toMatchObject({ status: 'merged' })
      const remove = (by: Device, memberId: string) => familyDevices(new Request(`${SITE}/family-devices?member=${memberId}`, {
        method: 'DELETE', headers: { authorization: `Device ${by.deviceId}.${by.secret}` } }), context)
      expect((await remove(old, admin.memberId)).status).toBe(409)
      // Nor is it one that could do it instead: of these two, the newer entry is the older one in the family.
      await age(owner, 3)
      await sql('update devices set revoked_at = now() where id = $1', [family.nursery.deviceId])
      expect((await remove(owner, admin.memberId)).status).toBe(200)
    })

    it('undoing waits if anything older than that phone would go, also after “That was me”', async () => {
      const { family, owner } = await home()
      await connect(owner, 'undo-old')
      const { body: { credential } } = await signIn('undo-old')
      const [{ id }] = await sql("select id from family_events where household_id = $1 and kind = 'account_connected'", [family.householdId])
      await sql("update family_events set at = now() - interval '100 days' where household_id = $1", [family.householdId])
      await age(credential, 100)
      const fresh = await addDevice(family, owner.memberId)
      const undo = { action: 'undo', connectionId: Number(id) }
      expect((await call(account, '/account', owner, { action: 'confirm', connectionId: Number(id) })).status).toBe(200)
      expect(await call(account, '/account', fresh, undo)).toMatchObject(tooNew)
      expect(await watches(credential)).toBe(true)
      expect(await sql('select 1 from members where id = $1 and account_id is not null', [owner.memberId])).toHaveLength(1)
      // What came after it, it may.
      await sql("update family_events set at = now() + interval '1 second' where household_id = $1", [family.householdId])
      await sql("update devices set created_at = now() + interval '1 second' where id = $1", [credential.deviceId])
      expect((await call(account, '/account', fresh, undo)).status).toBe(200)
      expect(await watches(credential)).toBe(false)
    })

    it.each(['account', 'phone', 'iPad'])('undoing waits also if only the %s is older', async older => {
      const { family, owner } = await home()
      await connect(owner, `undo-${older}`)
      const { body: { credential } } = await signIn(`undo-${older}`)
      const [{ id: monitorId }] = await sql("insert into monitors (household_id, room_name, display_name) values ($1, new_monitor_room_name(), 'Attic') returning id", [family.householdId])
      const attic = await addDevice({ ...family, monitorId }, null)
      const at = (which: string) => `now() ${older === which ? "- interval '100 days'" : "+ interval '1 minute'"}`
      const [{ id }] = await sql(`update family_events set at = ${at('account')} where household_id = $1 and kind = 'account_connected' returning id`, [family.householdId])
      await sql(`update devices set created_at = ${at('phone')} where id = $1`, [credential.deviceId])
      await sql(`insert into family_events (household_id, at, actor_member_id, actor_device_id, kind, subject_device_id, detail) values ($1, ${at('iPad')}, $2, $3, 'nursery_added', $4, $5)`,
        [family.householdId, owner.memberId, credential.deviceId, attic.deviceId, { nurseryId: monitorId, name: 'Attic' }])
      const fresh = await addDevice(family, owner.memberId)
      const undo = (nurseryIds: string[]) => call(account, '/account', fresh, { action: 'undo', connectionId: Number(id), nurseryIds })
      expect(await undo([attic.deviceId])).toMatchObject(tooNew)
      expect(await watches(credential)).toBe(true)
      // An iPad that isn't chosen stays, so it is no reason to wait.
      if (older === 'iPad') expect((await undo([])).status).toBe(200)
    })

    it('undoing waits while somebody who came in that way long ago could remove the same devices', async () => {
      const { family, owner, admin } = await home()
      await connect(owner, 'long-ago')
      const { body: { credential } } = await signIn('long-ago')
      const [{ id }] = await sql(`update family_events set at = now() - interval '200 days' where household_id = $1 and kind = 'account_connected' returning id`, [family.householdId])
      for (const { deviceId } of [owner, admin]) await sql('update devices set revoked_at = now() where id = $1', [deviceId])
      // The iPad came by way of that phone too.
      await sql(`insert into family_events (household_id, at, actor_member_id, actor_device_id, kind, subject_device_id, detail) values ($1, now() - interval '50 days', $2, $3, 'nursery_replaced', $4, $5)`,
        [family.householdId, owner.memberId, credential.deviceId, family.nursery.deviceId, { nurseryId: family.monitorId }])
      const fresh = await addDevice(family, owner.memberId)
      const undo = () => call(account, '/account', fresh, { action: 'undo', connectionId: Number(id) })
      await age(credential, 200)
      expect(await undo()).toMatchObject(tooNew)
      expect(await watches(credential)).toBe(true)
      // One that came in that way this week doesn't keep anybody from undoing it.
      await age(credential, 3)
      await age(fresh, 1)
      await sql('update devices set revoked_at = now() where id = $1', [family.nursery.deviceId])
      expect((await undo()).status).toBe(200)
      expect(await watches(credential)).toBe(false)
    })

    it('tells the owner and admins of a phone that became another person’s', async () => {
      const { family, owner, admin } = await home()
      const second = await addDevice(family, owner.memberId)
      await age(second, 100)
      await connect(owner, 'joined-entry')
      const [{ id }] = await sql("select id from family_events where household_id = $1 and kind = 'account_connected'", [family.householdId])
      await call(account, '/account', second, { action: 'confirm', connectionId: Number(id) })
      const nana = await addPerson(family, 'caregiver', 'Nana')
      await age(nana, 150)
      expect((await connect(nana, 'joined-entry', { confirmMemberId: owner.memberId })).body).toMatchObject({ status: 'merged' })
      const told = async (device: Device) => ((await call(nurseries, '/nurseries', device)).body.newAdditions ?? []).filter((item: any) => item.kind === 'entries_merged')
      for (const device of [owner, second]) {
        expect(await told(device)).toMatchObject([{ name: 'Nana\'s phone', was: 'Nana', person: 'Sam', role: 'owner', provider: 'google', by: null, gone: false, remove: { phone: nana.deviceId, disconnects: 'google' } }])
      }
      expect(await told(admin)).toMatchObject([{ person: 'Sam', remove: null }])
      expect(await told(nana)).toEqual([])
    })

    it('removing a newer phone waits if that disconnects an account that isn’t', async () => {
      const { family, owner } = await home()
      const nana = await addPerson(family, 'caregiver', 'Nana')
      await age(nana, 100)
      const fresh = await addDevice(family, owner.memberId)
      await age(fresh, 2)
      const [plain, hers] = [await addDevice(family, nana.memberId), await addDevice(family, nana.memberId)]
      const remove = (phone: Device) => familyDevices(new Request(`${SITE}/family-devices/${phone.deviceId}`, {
        method: 'DELETE', headers: { authorization: `Device ${fresh.deviceId}.${fresh.secret}` } }), context)
      expect((await remove(plain)).status).toBe(200)
      await connect(nana, 'nanas-account')
      expect((await remove(hers)).status).toBe(409)
    })

    it('an owner with one phone, who connected there and answered, is still told who comes in later', async () => {
      const family = await newFamily()
      await age(family.nursery, 400)
      const owner = await addPerson(family, 'owner', 'Sam')
      await age(owner, 300)
      await connect(owner, 'one-phone')
      const list = async () => (await call(nurseries, '/nurseries', owner)).body
      const { body: { credential: first } } = await signIn('one-phone')
      const before = await list()
      const [notice] = before.newConnections
      expect(before.newAdditions).toMatchObject([{ kind: 'device_signed_in', remove: { phone: first.deviceId }, listedIn: [notice.id] }])
      expect((await call(account, '/account', owner, { action: 'confirm', connectionId: notice.id })).status).toBe(200)
      const { body: { credential: second } } = await signIn('one-phone')
      const after = await list()
      expect(after.newConnections).toMatchObject([{ id: notice.id, here: true }])

      // What the phone makes of it: only the later one is news.
      vi.stubGlobal('window', { localStorage: memory() })
      vi.stubGlobal('document', { visibilityState: 'visible', addEventListener: () => undefined, removeEventListener: () => undefined })
      try {
        expect(nextAddition(before.newAdditions)).toBeNull()
        noteConnectionSeen(notice.id, before.newAdditions)
        expect(nextConnection(after.newConnections)).toBeNull()
        expect(nextAddition(after.newAdditions)).toMatchObject({ remove: { phone: second.deviceId } })
        noteSeen(nextAddition(after.newAdditions)!.id)
        expect(nextAddition(after.newAdditions)).toBeNull()
      } finally {
        vi.unstubAllGlobals()
        vi.stubGlobal('fetch', provider)
      }
    })

    it('“That was me” there counts for that phone only', async () => {
      const { family, owner } = await home()
      const second = await addDevice(family, owner.memberId)
      await age(second, 100)
      await connect(owner, 'answer-waits')
      const [{ id }] = await sql("select id from family_events where household_id = $1 and kind = 'account_connected'", [family.householdId])
      const confirm = (device: Device) => call(account, '/account', device, { action: 'confirm', connectionId: Number(id) })
      const fresh = await addDevice(family, owner.memberId)
      const answers = () => sql("select 1 from family_events where household_id = $1 and kind = 'connection_confirmed'", [family.householdId])
      expect((await confirm(fresh)).status).toBe(200)
      expect(await answers()).toEqual([])
      await confirm(second)
      expect(await answers()).toHaveLength(1)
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

    it('takes nobody for away who signed in just before', async () => {
      const family = await newFamily()
      const owner = await addPerson(family, 'owner')
      const person = await addPerson(family, 'caregiver', 'Nana')
      await connect(person, 'just-back')
      await remove(owner, person.deviceId, '?keep=1')
      // They finish a sign-in, which holds the family's lock, just as this looks for it.
      const other = await pool.connect()
      let finished: Promise<unknown> = Promise.resolve()
      beforeTransaction = async () => {
        await other.query('begin')
        await other.query('select 1 from households where id = $1 for update', [family.householdId])
        await other.query("insert into devices (household_id, monitor_id, member_id, display_name, kind, credential_hash) values ($1, $2, $3, 'Back', 'member', $4)",
          [family.householdId, family.monitorId, person.memberId, randomSecret()])
        finished = vi.waitFor(async () => {
          expect((await sql('select count(*)::int as waiting from pg_locks where not granted and pid <> pg_backend_pid()'))[0].waiting).toBeGreaterThan(0)
        }).finally(() => other.query('commit'))
      }
      try {
        expect((await remove(owner, person.memberId)).status).toBe(404)
        await finished
      } finally {
        beforeTransaction = async () => undefined
        other.release()
      }
      expect((await signIn('just-back')).body).toMatchObject({ status: 'signed_in' })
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
    const undone = { done: true, disconnected: true, stillLinked: [], nurseries: [], roles: [], noOwner: false }
    const noticesOn = async (device: Device) => (await call(nurseries, '/nurseries', device)).body.newConnections

    it('reaches the person on every device, and who manages them, but nobody else', async () => {
      const family = await newFamily()
      const owner = await addPerson(family, 'owner', 'Sam')
      const admin = await addPerson(family, 'admin', 'Alex')
      const other = await addPerson(family, 'caregiver', 'Nana')
      const tablet = await addDevice(family, admin.memberId)
      expect(await noticesOn(admin)).toBeUndefined()
      await connect(admin, 'notice')
      const notice = { id: expect.any(Number), provider: 'google', at: expect.any(String), memberName: 'Alex', connected: true, letIn: [], nurseries: [], roles: [], changes: [] }
      expect(await noticesOn(admin)).toEqual([{ ...notice, you: true, here: true }])
      expect(await noticesOn(tablet)).toEqual([{ ...notice, you: true, here: false }])
      expect(await noticesOn(owner)).toEqual([{ ...notice, you: false, here: false }])
      expect(await noticesOn(other)).toBeUndefined()
      expect(await noticesOn(family.nursery)).toBeUndefined()
      await call(account, '/account', admin, { action: 'disconnect' })
      // It let nobody in.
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
      expect((await call(account, '/account', tablet, { action: 'undo', connectionId: id })).body).toEqual(undone)
      expect(await watches(intruder)).toBe(false)
      expect(await watches(owner)).toBe(true)
      expect(await watches(tablet)).toBe(true)
      expect(liveKit.deleteRoom).toHaveBeenCalledWith(family.room)
      expect((await signIn('intruder')).body).toEqual({ status: 'no_family' })
    })

    it('is seen at the next look on every phone, as is whatever else an account or an invitation changes', async () => {
      const marks = fakeMarks()
      useMarksForTests(marks)
      try {
        const family = await newFamily()
        const owner = await addPerson(family, 'owner')
        const tablet = await addDevice(family, owner.memberId)
        /** That the family was marked anew, so that no pass from before counts. */
        const marked = async (what: string, work: () => Promise<{ status: number }>) => {
          const before = [...marks.kept.values()]
          expect([what, (await work()).status]).toEqual([what, 200])
          expect([what, marks.kept.size]).toEqual([what, 1])
          expect(before).not.toContain([...marks.kept.values()][0])
        }
        const noticed = async () => (await noticesOn(tablet))[0].id as number
        await marked('connect', () => connect(owner, 'marks'))
        await marked('sign in', () => signIn('marks'))
        const id = await noticed()
        await marked('confirm', () => call(account, '/account', owner, { action: 'confirm', connectionId: id }))
        await marked('disconnect', () => call(account, '/account', owner, { action: 'disconnect' }))
        await marked('connect again', () => connect(owner, 'marks-again'))
        const again = await noticed()
        await marked('undo', () => call(account, '/account', tablet, { action: 'undo', connectionId: again }))

        const [{ id: inviteId }] = await sql(
          `insert into pairing_invites (household_id, created_by_device_id, created_by_member_id, invite_hash, purpose, grant_role, expires_at, consumed_at)
           values ($1, $2, $3, $4, 'member', 'caregiver', now() + interval '1 day', now()) returning id`, [family.householdId, owner.deviceId, owner.memberId, randomSecret()])
        const [{ id: requestId }] = await sql(
          `insert into pairing_requests (invite_id, household_id, display_name, requested_credential_hash, fingerprint, purpose, monitor_id)
           values ($1, $2, 'Nana', $3, '123456', 'member', $4) returning id`, [inviteId, family.householdId, credentialHash(randomSecret()), family.monitorId])
        await marked('approve', () => call(pairingRequests, `/pairing-requests/${requestId}`, owner, { action: 'approve', code: '123456' }))
        const made = await call(familyInvites, '/family-invites', owner, { kind: 'device' })
        await marked('cancel', async () => familyInvites(new Request(`${SITE}/family-invites/${made.body.id}`, {
          method: 'DELETE', headers: { authorization: `Device ${owner.deviceId}.${owner.secret}` }
        }), context))
        await marked('sign out', () => call(account, '/account', owner, { action: 'sign_out' }))
      } finally {
        useMarksForTests(null)
      }
    })

    it('is marked before it is saved, whatever is answered or undone', async () => {
      const marks = fakeMarks()
      const order: string[] = []
      useMarksForTests({ ...marks, write: async (...given) => {
        await new Promise(resolve => setTimeout(resolve, 20))
        await marks.write(...given)
        order.push('marked')
      } })
      const saves = /connect_account\(|'connection_confirmed', me|'addition_confirmed', d\.member_id|disconnect_account\(|revoke_device\(/
      beforeTransaction = async () => { order.push('saving') }
      useQueryForTests(async (text, params) => {
        if (saves.test(text)) order.push('saving')
        return (await pool.query(text, params)).rows
      }, inTransaction)
      try {
        const family = await newFamily()
        const owner = await addPerson(family, 'owner')
        const tablet = await addDevice(family, owner.memberId)
        useStartForTests('2020-01-01T00:00:00Z')
        for (const [device, days] of [[owner, 300], [tablet, 200]] as const) await sql('update devices set created_at = now() - make_interval(days => $2) where id = $1', [device.deviceId, days])
        const first = async (work: () => Promise<{ status: number }>) => {
          order.length = 0
          expect((await work()).status).toBe(200)
          expect(order.slice(0, 2)).toEqual(['marked', 'saving'])
        }
        const { deviceSecret, completion } = await prove('order', owner)
        await first(() => call(finish, '/account-sign-in/finish', owner, { deviceSecret, completion }))
        await signIn('order')
        const { newConnections: [{ id: connectionId }], newAdditions: [{ id: additionId }] } = (await call(nurseries, '/nurseries', tablet)).body
        await first(() => call(account, '/account', tablet, { action: 'noted', additionId }))
        await first(() => call(account, '/account', tablet, { action: 'confirm', connectionId }))
        await first(() => call(account, '/account', tablet, { action: 'undo', connectionId }))
      } finally {
        beforeTransaction = async () => undefined
        useMarksForTests(null)
        useQueryForTests(async (text, params) => (await pool.query(text, params)).rows, inTransaction)
      }
    })

    it('reaches a page left open at its next look: who came in, and that somebody knows it', async () => {
      useMarksForTests(fakeMarks())
      const family = await newFamily()
      const owner = await addPerson(family, 'owner', 'Sam')
      const tablet = await addDevice(family, owner.memberId)
      useStartForTests('2020-01-01T00:00:00Z')
      for (const [device, days] of [[owner, 300], [tablet, 200]] as const) await sql('update devices set created_at = now() - make_interval(days => $2) where id = $1', [device.deviceId, days])
      let pass = ''
      const look = async () => {
        const response = await nurseries(new Request(`${SITE}/nurseries`, { headers: { authorization: `Device ${owner.deviceId}.${owner.secret}`, 'x-riselight-pass': pass } }), context)
        const body = await response.json() as any
        pass = body.pass
        return body
      }
      try {
        await connect(tablet, 'open-page')
        useMarksForTests(fakeMarks())
        await look()
        expect(await look()).not.toHaveProperty('nurseries')
        const { body: { credential } } = await signIn('open-page')
        const { newAdditions: [told] } = await look()
        expect(told).toMatchObject({ kind: 'device_signed_in', remove: { phone: credential.deviceId } })
        // As if that were a while ago.
        useMarksForTests(fakeMarks())
        await look()
        expect(await look()).not.toHaveProperty('nurseries')
        await call(account, '/account', tablet, { action: 'noted', additionId: told.id })
        expect(await look()).not.toHaveProperty('newAdditions')

        // Notices that can't be read are not taken for none.
        useMarksForTests(fakeMarks())
        const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
        for (const unreadable of [/as listed_in/, /notices as \(/]) {
          useQueryForTests(async (text, params) => {
            if (unreadable.test(text)) throw new Error('down')
            return (await pool.query(text, params)).rows
          }, inTransaction)
          pass = ''
          expect((await look()).nurseries).toHaveLength(1)
          expect((await look()).nurseries).toHaveLength(1)
        }
        expect(errors).toHaveBeenCalled()
      } finally {
        useMarksForTests(null)
        useQueryForTests(async (text, params) => (await pool.query(text, params)).rows, inTransaction)
      }
    })

    it('goes on closing the room after the response when that fails at first', async () => {
      const family = await newFamily()
      const owner = await addPerson(family, 'owner')
      const tablet = await addDevice(family, owner.memberId)
      await connect(owner, 'stays-open')
      await signIn('stays-open')
      const [{ id }] = await noticesOn(tablet)
      afterwards.length = 0
      liveKit.deleteRoom.mockRejectedValue(new Error('timeout'))
      vi.spyOn(console, 'error').mockImplementation(() => undefined)
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      try {
        expect((await call(account, '/account', tablet, { action: 'undo', connectionId: id })).body).toEqual({ ...undone, disconnected: false })
        expect(afterwards).toHaveLength(1)
        liveKit.deleteRoom.mockReset().mockResolvedValue(undefined)
        await vi.advanceTimersByTimeAsync(5_000)
        await afterwards[0]
        expect(liveKit.deleteRoom.mock.calls).toEqual([[family.room]])
      } finally {
        vi.useRealTimers()
        liveKit.deleteRoom.mockReset().mockResolvedValue(undefined)
      }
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

    describe('after a borrowed phone', () => {
      const undoOn = (device: Device, id: number, nurseryIds: string[] = []) => call(account, '/account', device, { action: 'undo', connectionId: id, nurseryIds })
      const confirmOn = (device: Device, id: number) => call(account, '/account', device, { action: 'confirm', connectionId: id })
      /** An invitation made on one device and approved on another (or the same). Null while nobody approved. */
      const invite = async (family: Family, by: Person | Device & { memberId: string }, role: MemberRole | null, name: string, approver: Device | null = by) => {
        const secret = randomSecret()
        const [{ id: inviteId }] = await sql(
          `insert into pairing_invites (household_id, created_by_device_id, created_by_member_id, invite_hash, purpose, grant_role, target_member_id, expires_at, consumed_at)
           values ($1, $2, $3, $4, $5::invite_purpose, $6::member_role, $7, now() + interval '1 day', $8) returning id`,
          [family.householdId, by.deviceId, by.memberId, randomSecret(), role ? 'member' : 'device', role, role ? null : by.memberId, name === '' ? null : new Date()])
        if (name === '') return { inviteId, person: null }
        const [{ id: requestId }] = await sql(
          `insert into pairing_requests (invite_id, household_id, display_name, requested_credential_hash, fingerprint, purpose, monitor_id)
           values ($1, $2, $3, $4, '123456', $5::invite_purpose, $6) returning id`,
          [inviteId, family.householdId, name, credentialHash(secret), role ? 'member' : 'device', family.monitorId])
        if (!approver) return { inviteId, person: null }
        const [{ result }] = await sql("select decide_join_request($1, $2, 'approve') as result", [requestId, approver.deviceId])
        return { inviteId, person: { deviceId: result.deviceId, memberId: result.memberId, secret } as Person }
      }
      /** The owner's phone was borrowed: the borrower connected their account there, and signed in on their own. */
      const borrowed = async (who: string) => {
        const family = await newFamily()
        const owner = await addPerson(family, 'owner', 'Sam')
        await connect(owner, who)
        const { body: { credential } } = await signIn(who)
        const [{ id }] = await noticesOn(owner)
        return { family, owner, intruder: { ...credential, memberId: owner.memberId } as Person, id: id as number }
      }

      it('is still said, and undone, once they disconnected the account', async () => {
        const { owner, intruder, id } = await borrowed('silenced')
        expect((await call(account, '/account', intruder, { action: 'disconnect' })).status).toBe(200)
        await sql("update family_events set at = at - interval '60 days' where id = $1", [id])
        expect(await noticesOn(owner)).toEqual([expect.objectContaining({
          id, connected: false, letIn: [{ name: 'Sam', devices: ['New phone'], wholly: false, removable: true }]
        })])
        expect((await undoOn(owner, id)).body).toEqual(undone)
        expect(await watches(intruder)).toBe(false)
        expect(await watches(owner)).toBe(true)
        expect(await noticesOn(owner)).toBeUndefined()
      })

      it('can’t be undone, or read, on a device that came in that way', async () => {
        const { family, owner, intruder, id } = await borrowed('undoes-it')
        const { person: second } = await invite(family, intruder, null, 'Second phone')
        for (const device of [intruder, second!]) {
          expect(await noticesOn(device)).toBeUndefined()
          expect(await undoOn(device, id)).toMatchObject({ status: 403, body: { reason: 'came_in_with_it' } })
        }
        expect(await watches(intruder)).toBe(true)
        expect(await noticesOn(owner)).toEqual([expect.objectContaining({ id, connected: true })])
      })

      it('puts out everybody they let in, and names them first', async () => {
        const { family, owner, intruder, id } = await borrowed('lets-in')
        const { person: second } = await invite(family, intruder, null, 'Second phone')
        const { person: friend } = await invite(family, second!, 'admin', 'Friend')
        // The friend's own account, and a phone that came in with that.
        await connect(friend!, 'friend-account')
        const { body: { credential: friends } } = await signIn('friend-account')
        const { person: nana } = await invite(family, friend!, 'caregiver', 'Nana')
        const kept = (await invite(family, owner, 'caregiver', 'Real nana')).person!
        const notice = (await noticesOn(owner)).find((item: any) => item.id === id)
        expect(notice.letIn).toEqual([
          { name: 'Friend', devices: ['Friend', 'New phone'], wholly: true, removable: true },
          { name: 'Nana', devices: ['Nana'], wholly: true, removable: true },
          { name: 'Sam', devices: ['New phone', 'Second phone'], wholly: false, removable: true }
        ])
        expect((await undoOn(owner, id)).body).toEqual(undone)
        for (const device of [intruder, second!, friend!, friends, nana!]) expect(await watches(device)).toBe(false)
        for (const device of [owner, kept]) expect(await watches(device)).toBe(true)
        expect((await sql('select display_name from members where household_id = $1 and removed_at is null order by 1', [family.householdId])).map(row => row.display_name))
          .toEqual(['Real nana', 'Sam'])
        for (const who of ['lets-in', 'friend-account']) {
          expect(await sql('select 1 from account_identities where subject = $1', [who])).toEqual([])
          expect((await signIn(who)).body).toEqual({ status: 'no_family' })
        }
        expect(await noticesOn(owner)).toBeUndefined()
      })

      it('cancels the invitations they left open, and no others', async () => {
        const { family, owner, intruder, id } = await borrowed('open-invitations')
        const theirs = [await invite(family, intruder, 'admin', ''), await invite(family, intruder, 'caregiver', 'Waiting', null)]
        const own = [await invite(family, owner, 'caregiver', ''), await invite(family, owner, 'caregiver', 'Expected', null)]
        await undoOn(owner, id)
        const open = async (list: { inviteId: string }[]) => (await sql(
          `select i.revoked_at is null as open, r.status from pairing_invites i left join pairing_requests r on r.invite_id = i.id
            where i.id = any($1::uuid[]) order by r.status nulls first`, [list.map(({ inviteId }) => inviteId)]))
        expect(await open(theirs)).toEqual([{ open: false, status: null }, { open: false, status: 'rejected' }])
        expect(await open(own)).toEqual([{ open: true, status: null }, { open: true, status: 'pending' }])
      })

      it('leaves a later connection of the real person alone', async () => {
        const { owner, intruder, id } = await borrowed('first-connection')
        await call(account, '/account', intruder, { action: 'disconnect' })
        await connect(owner, 'really-me')
        const { body: { credential: laptop } } = await signIn('really-me')
        expect((await undoOn(owner, id)).body).toMatchObject({ stillLinked: [] })
        expect(await watches(intruder)).toBe(false)
        expect(await watches(laptop)).toBe(true)
        expect((await call(account, '/account', owner)).body.connected).toMatchObject({ provider: 'google' })
        expect((await noticesOn(owner)).map((item: any) => item.connected)).toEqual([true])
      })

      it('also ends an account they connected instead, from the phone that came in', async () => {
        const { owner, intruder, id } = await borrowed('instead-1')
        await call(account, '/account', intruder, { action: 'disconnect' })
        await connect(intruder, 'instead-2')
        await undoOn(owner, id)
        expect((await call(account, '/account', owner)).body.connected).toBeNull()
        expect((await signIn('instead-2')).body).toEqual({ status: 'no_family' })
      })

      it('says who it could not remove, and removes the rest', async () => {
        const { family, owner, intruder, id } = await borrowed('takes-over')
        const { person: friend } = await invite(family, intruder, 'admin', 'Friend')
        await sql('select transfer_ownership($1, $2)', [intruder.deviceId, friend!.memberId])
        const friends = { name: 'Friend', devices: ['Friend'], wholly: true, removable: false }
        expect((await undoOn(owner, id)).body).toEqual({ ...undone, stillLinked: [friends] })
        expect(await watches(intruder)).toBe(false)
        expect(await noticesOn(owner)).toEqual([expect.objectContaining({ id, connected: false, letIn: [friends] })])
      })

      /** A nursery device they set up: in a room of its own, or in one the family has. */
      const addNursery = async (family: Family, by: Person, name: string, into: string | null = null) => {
        const monitorId = into ?? (await sql(
          'insert into monitors (household_id, room_name, display_name) values ($1, new_monitor_room_name(), $2) returning id', [family.householdId, name]))[0].id as string
        if (into) await sql("update devices set revoked_at = now() where monitor_id = $1 and kind = 'nursery'", [into])
        const device = await addDevice({ ...family, monitorId }, null, name)
        await sql(`insert into family_events (household_id, actor_member_id, actor_device_id, kind, subject_device_id, detail)
          values ($1, $2, $3, $4, $5, jsonb_build_object('nurseryId', $6::uuid, 'name', $7::text))`,
        [family.householdId, by.memberId, by.deviceId, into ? 'nursery_replaced' : 'nursery_added', device.deviceId, monitorId, name])
        return { ...device, monitorId }
      }
      const listed = (nursery: Device, name: string, added = true, removable = true) => ({ id: nursery.deviceId, name, added, removable })

      it('stays while a nursery device they added is linked, and removes it only when it is chosen', async () => {
        const { family, owner, intruder, id } = await borrowed('attic')
        const attic = await addNursery(family, intruder, 'Attic')
        const { person } = await invite(family, owner, 'caregiver', 'Let in there', attic)
        expect(await noticesOn(owner)).toEqual([expect.objectContaining({ nurseries: [listed(attic, 'Attic')] })])
        // One that isn't theirs is never touched, whatever the page sends.
        expect((await undoOn(owner, id, [family.nursery.deviceId])).body).toEqual({ ...undone, nurseries: [listed(attic, 'Attic')] })
        expect(await watches(person!)).toBe(false)
        expect(await watches(attic)).toBe(true)
        expect(await watches(family.nursery)).toBe(true)
        expect(await noticesOn(owner)).toEqual([expect.objectContaining({ connected: false, letIn: [], nurseries: [listed(attic, 'Attic')] })])

        expect((await undoOn(owner, id, [attic.deviceId])).body).toEqual(undone)
        expect(await watches(attic)).toBe(false)
        expect((await call(nurseries, '/nurseries', owner)).body.nurseries.map((item: any) => item.displayName)).toEqual(['Nursery'])
        expect(await noticesOn(owner)).toBeUndefined()
        // It takes nobody out and lets nobody in any more.
        await expect(sql('select revoke_device($1, $2)', [attic.deviceId, owner.deviceId])).rejects.toThrow('not authorized')
      })

      it('unlinks a device that took the place of another, and keeps the room', async () => {
        const { family, owner, intruder, id } = await borrowed('took-its-place')
        await addNursery(family, intruder, 'Nursery', family.monitorId)
        const theirs = await addNursery(family, intruder, 'Nursery', family.monitorId)
        const lost = [{ kind: 'nursery_replaced', name: 'Nursery', to: null }]
        expect((await noticesOn(owner))[0].changes).toEqual(lost)
        expect((await undoOn(owner, id)).body.nurseries).toEqual([listed(theirs, 'Nursery', false)])
        const [{ room_name: before }] = await sql('select room_name from monitors where id = $1', [family.monitorId])
        expect((await undoOn(owner, id, [theirs.deviceId])).body).toEqual(undone)
        expect(await watches(theirs)).toBe(false)
        const [room] = await sql('select room_name, removed_at from monitors where id = $1', [family.monitorId])
        expect(room.removed_at).toBeNull()
        expect(room.room_name).not.toBe(before)
        expect(liveKit.deleteRoom).toHaveBeenCalledWith(before)
      })

      it('doesn’t call an iPad lost that the family linked again', async () => {
        const { family, owner, intruder } = await borrowed('linked-again')
        await addNursery(family, intruder, 'Nursery', family.monitorId)
        await addNursery(family, owner, 'Nursery', family.monitorId)
        expect(await noticesOn(owner)).toEqual([expect.objectContaining({ nurseries: [], changes: [] })])
      })

      it('names who was removed, however often a room was renamed after', async () => {
        const { family, owner, intruder } = await borrowed('renames')
        const nana = await addPerson(family, 'caregiver', 'Nana')
        await sql('select remove_member($1, $2)', [intruder.deviceId, nana.memberId])
        for (let time = 0; time < 21; time++) await sql('select rename_nursery($1, $2, $3)', [intruder.deviceId, family.monitorId, `Room ${time}`])
        const [{ changes }] = await noticesOn(owner)
        expect(changes).toHaveLength(20)
        expect(changes[0]).toEqual({ kind: 'member_removed', name: 'Nana', to: null })
        expect(changes[19]).toMatchObject({ kind: 'nursery_renamed', to: 'Room 20' })
      })

      it('unlinks the device of the family’s last room too', async () => {
        const { family, owner, intruder, id } = await borrowed('last-room')
        const attic = await addNursery(family, intruder, 'Attic')
        await sql('select remove_nursery($1, $2)', [intruder.deviceId, family.monitorId])
        expect((await noticesOn(owner))[0].changes).toEqual([{ kind: 'nursery_removed', name: 'Nursery', to: null }])
        expect((await undoOn(owner, id, [attic.deviceId])).body).toEqual(undone)
        expect(await watches(attic)).toBe(false)
        expect(await sql('select display_name from monitors where household_id = $1 and removed_at is null', [family.householdId])).toEqual([{ display_name: 'Attic' }])
      })

      it('leaves a nursery device to who may remove one', async () => {
        const { family, owner, intruder, id } = await borrowed('no-right')
        const attic = await addNursery(family, intruder, 'Attic')
        await sql("update members set access_role = 'caregiver' where id = $1", [owner.memberId])
        expect((await undoOn(owner, id, [attic.deviceId])).body).toMatchObject({ nurseries: [listed(attic, 'Attic', true, false)] })
        expect(await watches(attic)).toBe(true)
      })

      it.each(['owner', 'admin'] as const)('stays while somebody they made %s is that, and names them', async role => {
        const { family, owner, intruder, id } = await borrowed(`raises-${role}`)
        const nana = await addPerson(family, 'caregiver', 'Nana')
        if (role === 'owner') await sql('select transfer_ownership($1, $2)', [intruder.deviceId, nana.memberId])
        else await sql("select change_member_role($1, $2, 'admin', null)", [intruder.deviceId, nana.memberId])
        const roles = [{ name: 'Nana', role }]
        expect(await noticesOn(owner)).toEqual([expect.objectContaining({ letIn: [expect.anything()], roles })])
        expect((await undoOn(owner, id)).body).toEqual({ ...undone, roles })
        expect(await noticesOn(owner)).toEqual([expect.objectContaining({ connected: false, letIn: [], roles })])
        expect(await watches(nana)).toBe(true)
        // Until somebody else decided about it, or they are gone.
        if (role === 'owner') await sql('select revoke_monitor_device($1, $2, null)', [family.nursery.deviceId, nana.deviceId])
        else await sql("select change_member_role($1, $2, 'caregiver', null)", [owner.deviceId, nana.memberId])
        expect(await noticesOn(owner)).toBeUndefined()
        if (role === 'admin') {
          await sql("select change_member_role($1, $2, 'admin', null)", [owner.deviceId, nana.memberId])
          expect(await noticesOn(owner)).toBeUndefined()
        }
      })

      it('says when nobody is the owner any more', async () => {
        const { family, owner, intruder, id } = await borrowed('no-owner')
        const nana = await addPerson(family, 'caregiver', 'Nana')
        await sql('select transfer_ownership($1, $2)', [intruder.deviceId, nana.memberId])
        await sql('select revoke_monitor_device($1, $2, null)', [family.nursery.deviceId, nana.deviceId])
        expect((await undoOn(owner, id)).body).toEqual({ ...undone, noOwner: true })
      })

      it('puts out whom they invited, also if somebody else approved it', async () => {
        const { family, owner, intruder, id } = await borrowed('invites')
        const { person } = await invite(family, intruder, 'caregiver', 'Friend', family.nursery)
        const { person: nana } = await invite(family, owner, 'caregiver', 'Nana', family.nursery)
        expect((await undoOn(owner, id)).body).toEqual(undone)
        expect(await watches(person!)).toBe(false)
        expect(await watches(nana!)).toBe(true)
      })

      it('says what else they did to the family, not to each other', async () => {
        const { family, owner, intruder, id } = await borrowed('damage')
        const nana = await addPerson(family, 'caregiver', 'Nana')
        const alex = await addPerson(family, 'caregiver', 'Alex')
        await addDevice(family, alex.memberId, 'Alex’s tablet')
        await connect(alex, 'alex-account')
        const [open, waiting] = [await invite(family, owner, 'caregiver', ''), await invite(family, owner, 'caregiver', 'Expected', null)]
        const own = await invite(family, intruder, 'caregiver', '')
        const { person: friend } = await invite(family, intruder, 'caregiver', 'Friend')
        const attic = await addNursery(family, intruder, 'Attic')
        for (const [text, ...params] of [
          ['select remove_member($1, $2)', nana.memberId],
          ['select remove_member($1, $2)', friend!.memberId],
          ['select revoke_monitor_device($1, $2, null)', alex.deviceId],
          ["select rename_nursery($1, $2, 'Den')", family.monitorId],
          ['select remove_nursery($1, $2)', attic.monitorId]
        ] as [string, string][]) await sql(text, [intruder.deviceId, ...params])
        for (const { inviteId } of [open, own]) {
          const response = await familyInvites(new Request(`${SITE}/family-invites/${inviteId}`, {
            method: 'DELETE', headers: { authorization: `Device ${intruder.deviceId}.${intruder.secret}` }
          }), context)
          expect(response.status).toBe(200)
        }
        const [{ id: requestId }] = await sql('select id from pairing_requests where invite_id = $1', [waiting.inviteId])
        await sql("select decide_join_request($1, $2, 'reject')", [requestId, intruder.deviceId])
        const [{ changes }] = await noticesOn(owner)
        expect(changes).toEqual([
          { kind: 'member_removed', name: 'Nana', to: null },
          { kind: 'device_revoked', name: 'Alex\'s phone', to: null },
          { kind: 'account_disconnected', name: 'Alex', to: null },
          { kind: 'nursery_renamed', name: 'Nursery', to: 'Den' },
          { kind: 'invite_cancelled', name: null, to: null },
          { kind: 'join_rejected', name: 'Expected', to: null }
        ])
        // It gives nobody access, so it keeps no notice.
        expect((await undoOn(owner, id)).body).toEqual(undone)
        expect(await noticesOn(owner)).toBeUndefined()
      })

      it('doesn’t count what a device did before it came in', async () => {
        const { family, owner, id } = await borrowed('before')
        const laptop = await addPerson(family, 'admin', 'Sam on a laptop')
        const { person: nana } = await invite(family, laptop, 'caregiver', 'Nana')
        const { person: early } = await invite(family, laptop, 'caregiver', 'Early', family.nursery)
        const { inviteId } = await invite(family, laptop, 'caregiver', 'Asked early', null)
        const uncle = await addPerson(family, 'caregiver', 'Uncle')
        await sql('select remove_member($1, $2)', [laptop.deviceId, uncle.memberId])
        expect((await connect(laptop, 'before', { confirmMemberId: owner.memberId })).body.status).toBe('merged')
        const [{ id: requestId }] = await sql('select id from pairing_requests where invite_id = $1', [inviteId])
        await sql("select decide_join_request($1, $2, 'approve')", [requestId, family.nursery.deviceId])
        const { person: later } = await invite(family, { ...laptop, memberId: owner.memberId }, 'caregiver', 'Later')
        const [notice] = await noticesOn(owner)
        expect(notice.letIn.map((person: any) => person.name)).toEqual(['Later', 'Sam'])
        expect(notice.changes).toEqual([])
        await undoOn(owner, id)
        for (const device of [nana!, early!]) expect(await watches(device)).toBe(true)
        for (const device of [laptop, later!]) expect(await watches(device)).toBe(false)
      })

      it('keeps somebody who has an account of their own', async () => {
        const { family, owner, intruder, id } = await borrowed('own-account')
        const nana = await addPerson(family, 'caregiver', 'Nana')
        await connect(nana, 'nana-account')
        const { person: added } = await invite(family, nana, null, 'New one', intruder)
        await sql('select sign_out_device($1)', [nana.deviceId])
        expect((await noticesOn(owner))[0].letIn).toContainEqual({ name: 'Nana', devices: ['New one'], wholly: false, removable: true })
        await undoOn(owner, id)
        expect(await watches(added!)).toBe(false)
        expect((await signIn('nana-account')).body.status).toBe('signed_in')
      })

      it('isn’t said again to somebody who said it was them, on any device', async () => {
        const { family, owner, intruder, id } = await borrowed('really-them')
        const tablet = await addDevice(family, owner.memberId)
        // On the phone it was done on, whoever had borrowed it could say so.
        expect((await confirmOn(owner, id)).status).toBe(200)
        expect(await noticesOn(tablet)).toHaveLength(1)
        expect((await confirmOn(intruder, id)).status).toBe(403)
        expect((await confirmOn(await addPerson(family, 'caregiver'), id)).status).toBe(403)
        expect((await confirmOn(await addPerson(await newFamily(), 'owner'), id)).status).toBe(404)
        expect((await confirmOn(family.nursery, id)).status).toBe(403)
        expect(await noticesOn(tablet)).toHaveLength(1)
        for (let time = 0; time < 2; time++) expect((await confirmOn(tablet, id)).status).toBe(200)
        expect(await sql("select 1 from family_events where household_id = $1 and kind = 'connection_confirmed'", [family.householdId])).toHaveLength(1)
        for (const device of [owner, tablet, await addDevice(family, owner.memberId)]) expect(await noticesOn(device)).toBeUndefined()
      })

      it('is remembered for that person only', async () => {
        const family = await newFamily()
        const owner = await addPerson(family, 'owner', 'Sam')
        const nana = await addPerson(family, 'caregiver', 'Nana')
        const tablet = await addDevice(family, nana.memberId)
        await connect(nana, 'nana-said-so')
        const [{ id }] = await noticesOn(tablet)
        await confirmOn(tablet, id)
        expect(await noticesOn(nana)).toBeUndefined()
        expect(await noticesOn(owner)).toHaveLength(1)
        await confirmOn(owner, id)
        expect(await noticesOn(owner)).toBeUndefined()
      })

      it('leaves no way in to a sign-in at the same moment', async () => {
        for (let round = 0; round < 10; round++) {
          await sql('delete from api_rate_limits')
          const who = `race-sign-in-${round}`
          const { family, owner, id } = await borrowed(who)
          const { deviceSecret, completion } = await prove(who)
          const [answer, late] = await Promise.all([
            undoOn(owner, id), call(finish, '/account-sign-in/finish', null, { deviceSecret, completion, deviceName: 'Late' })])
          expect(answer.status).toBe(200)
          if (late.body.credential) expect(await watches(late.body.credential)).toBe(false)
          expect(await sql('select display_name from devices where household_id = $1 and member_id is not null and revoked_at is null', [family.householdId])).toEqual([{ display_name: 'Sam\'s phone' }])
          expect((await signIn(who)).body).toEqual({ status: 'no_family' })
        }
      })

      it.each([
        ['an invitation', familyInvites, '/family-invites', { kind: 'member', role: 'admin' }],
        ['a pairing code', pairingInvites, '/pairing-invites', {}]
      ])('leaves %s made at the same moment closed', async (_what, handler, path, body) => {
        for (let round = 0; round < 10; round++) {
          await sql('delete from api_rate_limits')
          const { family, owner, intruder, id } = await borrowed(`race-${path}-${round}`)
          const [answer, made] = await Promise.all([undoOn(owner, id), call(handler, path, intruder, body)])
          expect(answer.status).toBe(200)
          expect([201, 401, 403]).toContain(made.status)
          expect(await sql('select 1 from pairing_invites where household_id = $1 and revoked_at is null', [family.householdId])).toEqual([])
        }
        // For certain: it was let in, and waits for the family while the undo goes on.
        const { family, intruder } = await borrowed(`waits-${path}`)
        const undoing = await pool.connect()
        try {
          await undoing.query('begin')
          await undoing.query('select 1 from households where id = $1 for update', [family.householdId])
          const made = call(handler, path, intruder, body)
          await new Promise(resolve => setTimeout(resolve, 200))
          await undoing.query('update devices set revoked_at = now() where id = $1', [intruder.deviceId])
          await undoing.query('commit')
          expect((await made).status).toBe(403)
        } finally {
          undoing.release()
        }
        expect(await sql('select 1 from pairing_invites where household_id = $1', [family.householdId])).toEqual([])
      })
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

  it('clears the counts for the limits once no limit needs them', async () => {
    await sql(`insert into api_rate_limits (key, window_started_at) values ('old:10.0.0.9', now() - interval '25 hours'), ('new:10.0.0.9', now() - interval '23 hours'),
      ('approve-code:old', now() - interval '193 hours'), ('approve-code:waiting', now() - interval '190 hours')`)
    await runScheduled(new Date('2030-01-01T09:01:00Z'))
    expect(await sql("select key from api_rate_limits where key like '%10.0.0.9' or key like 'approve-code:%' order by 1"))
      .toEqual([{ key: 'approve-code:waiting' }, { key: 'new:10.0.0.9' }])
  })

  it('promises no sign-in where it is not offered', async () => {
    const family = await newFamily()
    const [owner, sitter, other] = [await addPerson(family, 'owner'), await addPerson(family, 'sitter'), await addPerson(family, 'caregiver')]
    await connect(owner, 'promised')
    const shown = async (device: Device) => (({ accounts, signsInWith }) => ({ accounts, signsInWith }))((await call(nurseries, '/nurseries', device)).body)
    expect(await shown(owner)).toEqual({ accounts: true, signsInWith: 'google' })
    expect(await shown(other)).toEqual({ accounts: true })
    for (const device of [sitter, family.nursery]) expect(await shown(device)).toEqual({})
    const key = process.env.APPLE_PRIVATE_KEY!
    vi.stubEnv('GOOGLE_CLIENT_SECRET', '')
    try {
      // Google alone is missing here; with Apple missing too, only who has an account can still disconnect it.
      expect(await shown(owner)).toEqual({ accounts: true })
      vi.stubEnv('APPLE_PRIVATE_KEY', '')
      expect(await shown(owner)).toEqual({ accounts: true })
      expect(await shown(other)).toEqual({})
    } finally {
      vi.stubEnv('GOOGLE_CLIENT_SECRET', 'google-secret')
      vi.stubEnv('APPLE_PRIVATE_KEY', key)
    }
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
