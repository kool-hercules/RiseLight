// Remote invites (family-invites, redeeming and approving them, sitter expiry)
// end to end against a real Postgres. Runs only when MONITOR_TEST_DATABASE_URL
// points at a disposable database.
import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const liveKit = vi.hoisted(() => ({
  deleteRoom: vi.fn(async (_room: string) => undefined),
  listRooms: vi.fn(async () => [] as { name: string }[]),
  listParticipants: vi.fn(async (_room: string) => [] as { identity: string; metadata: string }[])
}))

vi.mock('livekit-server-sdk', async original => ({
  ...await original<typeof import('livekit-server-sdk')>(),
  RoomServiceClient: class {
    deleteRoom = liveKit.deleteRoom
    listRooms = liveKit.listRooms
    listParticipants = liveKit.listParticipants
  }
}))

import { useQueryForTests } from '../netlify/functions/_lib/db'
import bootstrap from '../netlify/functions/monitor-bootstrap'
import pairingInvites from '../netlify/functions/pairing-invites'
import redeemEndpoint from '../netlify/functions/pairing-redeem'
import requests from '../netlify/functions/pairing-requests'
import devicesEndpoint from '../netlify/functions/family-devices'
import familyInvites from '../netlify/functions/family-invites'
import mediaToken from '../netlify/functions/media-token'
import { expireSitters } from '../netlify/functions/expire-sitters'
import { credentialHash } from '../netlify/functions/_lib/server'
import { inviteCodeHash } from '../netlify/functions/_lib/invites'
import { randomSecret } from '../utils/monitorSecurity'
import { normalizeInviteCode } from '../utils/inviteCode'
import type { CreatedFamilyInvite, DeviceCredential, FamilyDevice, FamilyInvitesResponse, MemberRole, PairingRequest } from '../types/monitor'
import { migrate } from '../scripts/lib/migrations.mjs'
import { transactionsOn } from './helpers/transactionsOn'

const url = process.env.MONITOR_TEST_DATABASE_URL
// Postgres on a busy CI machine: a test can take longer than the usual 5 seconds.
vi.setConfig({ testTimeout: 20_000 })
const schema = `family_invites_${randomUUID().replace(/-/g, '')}`
let pool: pg.Pool
let ipCounter = 0

const freshIp = () => `10.${++ipCounter >> 8}.${ipCounter & 255}.1`
const context = (ip = freshIp()) => ({ ip }) as never
const auth = (credential: DeviceCredential) => ({ authorization: `Device ${credential.deviceId}.${credential.secret}`, 'x-riselight-client': 'riselight-web; api=2' })
const call = (method: string, path: string, headers: Record<string, string> = {}, body?: unknown) =>
  new Request(`https://riselight.test${path}`, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers }
  })
const sql = async <T = Record<string, any>>(text: string, params: unknown[] = []): Promise<T[]> => (await pool.query(text, params)).rows as T[]

const tokenOf = (link: string): string => new URLSearchParams(new URL(link).hash.slice(1)).get('i')!

const newNursery = async (): Promise<DeviceCredential> =>
  (await (await bootstrap(call('POST', '/monitor-bootstrap', {}, { displayName: 'Nursery' }), context())).json() as { credential: DeviceCredential }).credential

const answer = (approver: DeviceCredential, requestId: string, body: Record<string, unknown>, headers: Record<string, string> = {}) =>
  requests(call('POST', `/pairing-requests/${requestId}`, { ...auth(approver), ...headers }, body), context())
/** Answers as the app does: for someone remote, with the code they read out. */
const decide = async (approver: DeviceCredential, requestId: string, action: 'approve' | 'reject' = 'approve') => {
  const [remote] = await sql("select fingerprint from pairing_requests where id = $1 and purpose <> 'nursery_pairing'", [requestId])
  return await answer(approver, requestId, remote && action === 'approve' ? { action, code: remote.fingerprint } : { action })
}
const status = (requestId: string, secret: string) =>
  requests(call('GET', `/pairing-requests/${requestId}`, { 'x-pairing-device-secret': secret }), context())
const redeem = (body: Record<string, unknown>, ip?: string) =>
  redeemEndpoint(call('POST', '/pairing-invites/redeem', {}, { deviceName: 'Grandma', deviceSecret: randomSecret(), ...body }), context(ip))
const media = (credential: DeviceCredential) => mediaToken(call('POST', '/media-token', auth(credential), {}), context())

/** Pairs a phone with the nursery's QR code; the first becomes owner. */
const pairInPerson = async (nursery: DeviceCredential, name: string): Promise<DeviceCredential> => {
  const { invite } = await (await pairingInvites(call('POST', '/pairing-invites', auth(nursery), {}), context())).json() as { invite: string }
  const deviceSecret = randomSecret()
  const { requestId } = await (await redeem({ invite, deviceName: name, deviceSecret })).json() as { requestId: string }
  expect((await decide(nursery, requestId)).status).toBe(200)
  return (await (await status(requestId, deviceSecret)).json() as { credential: DeviceCredential }).credential
}

const setRole = (person: DeviceCredential, role: MemberRole, expiresAt: string | null = null) =>
  sql('update members set access_role = $2, access_expires_at = $3 where id = (select member_id from devices where id = $1)', [person.deviceId, role, expiresAt])

interface Family { nursery: DeviceCredential; owner: DeviceCredential; admin: DeviceCredential; caregiver: DeviceCredential; sitter: DeviceCredential }
const newFamily = async (): Promise<Family> => {
  const nursery = await newNursery()
  const owner = await pairInPerson(nursery, 'Evan')
  const admin = await pairInPerson(nursery, 'Sam')
  const caregiver = await pairInPerson(nursery, 'Nana')
  const sitter = await pairInPerson(nursery, 'Riley')
  await setRole(admin, 'admin')
  await setRole(sitter, 'sitter', inHours(4))
  return { nursery, owner, admin, caregiver, sitter }
}

const inHours = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString()

const createRaw = (actor: DeviceCredential, body: unknown) => familyInvites(call('POST', '/family-invites', auth(actor), body), context())
const create = async (actor: DeviceCredential, body: Record<string, unknown> = {}): Promise<CreatedFamilyInvite> => {
  const response = await createRaw(actor, { kind: 'member', role: 'caregiver', ...body })
  expect(response.status).toBe(201)
  return await response.json() as CreatedFamilyInvite
}
const list = async (actor: DeviceCredential): Promise<FamilyInvitesResponse> => {
  const response = await familyInvites(call('GET', '/family-invites', auth(actor)), context())
  expect(response.status).toBe(200)
  return await response.json() as FamilyInvitesResponse
}
const cancel = (actor: DeviceCredential, id: string) => familyInvites(call('DELETE', `/family-invites/${id}`, auth(actor)), context())

/** Redeems an invite the way the join screen does. */
const ask = async (invite: CreatedFamilyInvite, deviceName = 'Grandma') => {
  const deviceSecret = randomSecret()
  const response = await redeem({ invite: tokenOf(invite.link), deviceName, deviceSecret })
  expect(response.status).toBe(202)
  const body = await response.json() as { requestId: string; fingerprint: string; inviterName: string; kind: string; expiresAt: string }
  return { ...body, deviceSecret }
}
const collect = async (joining: { requestId: string; deviceSecret: string }): Promise<DeviceCredential> => {
  const body = await (await status(joining.requestId, joining.deviceSecret)).json() as { status: string; credential: DeviceCredential }
  expect(body.status).toBe('approved')
  return body.credential
}
const memberOf = async (credential: DeviceCredential) => (await sql(
  `select m.id, m.display_name, m.access_role::text as access_role, m.access_expires_at, m.removed_at, m.invited_by_member_id
     from members m join devices d on d.member_id = m.id where d.id = $1`, [credential.deviceId]))[0]
const inviteStatus = async (actor: DeviceCredential, id: string) => (await list(actor)).invites.find(invite => invite.id === id)?.status

describe.skipIf(!url)('remote invites on Postgres', () => {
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
    pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}`, max: 12 })
    useQueryForTests(async (text, params) => (await pool.query(text, params)).rows, transactionsOn(pool))
  })

  afterAll(async () => {
    useQueryForTests(null)
    await pool?.query(`drop schema ${schema} cascade`)
    await pool?.end()
  })

  beforeEach(async () => {
    vi.clearAllMocks()
    await sql('delete from api_rate_limits')
  })
  afterEach(() => vi.restoreAllMocks())

  describe('the whole flow', () => {
    it('lets the owner invite someone from their phone, who joins once approved, without the nursery device', async () => {
      const { owner } = await newFamily()
      const invite = await create(owner, { label: 'Grandma' })
      expect(Date.parse(invite.expiresAt) - Date.now()).toBeGreaterThan(23.9 * 3_600_000)

      const joining = await ask(invite, "Grandma's iPhone")
      expect(joining).toMatchObject({ kind: 'member', inviterName: 'Evan' })
      expect(joining.fingerprint).toMatch(/^\d{3} \d{3}$/)
      expect(await (await status(joining.requestId, joining.deviceSecret)).json()).toEqual({ status: 'pending' })

      const waiting = (await list(owner)).pending
      expect(waiting).toEqual([expect.objectContaining({
        id: joining.requestId, displayName: "Grandma's iPhone", label: 'Grandma', invitedBy: 'Evan',
        role: 'caregiver', purpose: 'member', canDecide: true
      })])

      expect((await decide(owner, joining.requestId)).status).toBe(200)
      const grandma = await collect(joining)
      expect(grandma.role).toBe('viewer')
      expect((await media(grandma)).status).toBe(200)
      expect(await memberOf(grandma)).toMatchObject({ display_name: "Grandma's iPhone", access_role: 'caregiver', access_expires_at: null })
      expect(await inviteStatus(owner, invite.id)).toBe('joined')
      const events = await sql('select kind from family_events where household_id = $1 order by id', [owner.householdId])
      expect(events.map(event => event.kind).slice(-2)).toEqual(['invite_created', 'member_joined'])
    })

    it('gives no access before approval, and none after a rejection', async () => {
      const { owner } = await newFamily()
      const joining = await ask(await create(owner))
      const guess = { deviceId: joining.requestId, secret: joining.deviceSecret } as DeviceCredential
      expect((await media(guess)).status).toBe(401)
      expect((await decide(owner, joining.requestId, 'reject')).status).toBe(200)
      expect(await (await status(joining.requestId, joining.deviceSecret)).json()).toEqual({ status: 'rejected' })
      expect((await decide(owner, joining.requestId)).status).toBe(404)
      expect((await media(guess)).status).toBe(401)
    })

    it('allows several invites at once, untouched by a new in-person code', async () => {
      const { owner, nursery } = await newFamily()
      const first = await create(owner)
      const second = await create(owner)
      await pairingInvites(call('POST', '/pairing-invites', auth(nursery), {}), context())
      await ask(first)
      await ask(second)
    })

    it('shows the request on the nursery device, which may approve it too', async () => {
      const { owner, nursery } = await newFamily()
      const joining = await ask(await create(owner))
      const body = await (await devicesEndpoint(call('GET', '/family-devices', auth(nursery)), context())).json() as { pending: PairingRequest[] }
      expect(body.pending).toEqual([expect.objectContaining({ id: joining.requestId, purpose: 'member', role: 'caregiver', canDecide: true })])
      expect((await decide(nursery, joining.requestId)).status).toBe(200)
    })

    it('keeps remote requests from nursery builds that would show them in place of their QR code, but not in-person ones', async () => {
      const { owner, nursery } = await newFamily()
      const remote = await ask(await create(owner, { role: 'admin' }))
      const { invite } = await (await pairingInvites(call('POST', '/pairing-invites', auth(nursery), {}), context())).json() as { invite: string }
      const { requestId: inPerson } = await (await redeem({ invite })).json() as { requestId: string }
      const seen = async (who: DeviceCredential, client?: string) => {
        const { authorization } = auth(who)
        const headers = { authorization, ...(client ? { 'x-riselight-client': client } : {}) }
        const body = await (await devicesEndpoint(call('GET', '/family-devices', headers), context())).json() as { pending: PairingRequest[] }
        return body.pending.map(request => request.id).sort()
      }
      expect(await seen(nursery)).toEqual([inPerson])
      expect(await seen(nursery, 'riselight-ios; api=1')).toEqual([inPerson])
      expect(await seen(nursery, 'riselight-ios; api=2')).toEqual([inPerson, remote.requestId].sort())
      expect(await seen(owner, 'riselight-ios; api=1')).toEqual([inPerson, remote.requestId].sort())
    })
  })

  describe('tokens', () => {
    it('puts the token in the fragment, stores only hashes, and never returns it again', async () => {
      const { owner } = await newFamily()
      const invite = await create(owner)
      const link = new URL(invite.link)
      expect(link.origin + link.pathname + link.search).toBe('https://riselight.test/join/')
      const token = tokenOf(invite.link)
      const code = normalizeInviteCode(invite.code)!
      expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/)
      expect(invite.code).toMatch(/^RL-[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}$/)

      const [row] = await sql('select * from pairing_invites where id = $1', [invite.id])
      expect(row.invite_hash).toBe(credentialHash(token))
      expect(row.short_code_hash).toBe(inviteCodeHash(code))
      const everything = JSON.stringify([
        row,
        await sql('select * from family_events where household_id = $1', [owner.householdId]),
        await sql('select * from api_rate_limits'),
        await list(owner)
      ])
      expect(everything).not.toContain(token)
      expect(everything).not.toContain(code)
      expect(everything).not.toContain(invite.code)
    })

    it('never logs a token, code or device secret, even when the database fails', async () => {
      const { owner } = await newFamily()
      const lines: string[] = []
      for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
        vi.spyOn(console, method).mockImplementation((...args) => { lines.push(args.map(String).join(' ')) })
      }
      const invite = await create(owner)
      const joining = await ask(invite)
      await redeem({ invite: tokenOf(invite.link) })
      await status(joining.requestId, joining.deviceSecret)
      const spare = await create(owner)
      const deviceSecret = randomSecret()
      useQueryForTests(async () => { throw new Error('connection refused') })
      try {
        expect((await redeem({ invite: tokenOf(spare.link), deviceSecret })).status).toBe(503)
        expect((await redeem({ code: spare.code, deviceSecret })).status).toBe(503)
        expect((await createRaw(owner, { kind: 'member', role: 'caregiver' })).status).toBe(503)
      } finally {
        useQueryForTests(async (text, params) => (await pool.query(text, params)).rows, transactionsOn(pool))
      }
      expect(lines.length).toBeGreaterThan(0)
      const secrets = [tokenOf(invite.link), invite.code, tokenOf(spare.link), spare.code, normalizeInviteCode(spare.code)!, deviceSecret, joining.deviceSecret, owner.secret]
      for (const secret of secrets) expect(lines.join('\n')).not.toContain(secret)
    })

    it('works exactly once, however many people open it at the same moment', async () => {
      const { owner } = await newFamily()
      const invite = await create(owner)
      const answers = await Promise.all(Array.from({ length: 6 }, (_, index) =>
        redeem(index % 2 ? { code: invite.code } : { invite: tokenOf(invite.link) })))
      expect(answers.map(answer => answer.status).sort()).toEqual([202, 410, 410, 410, 410, 410])
      const [{ count }] = await sql('select count(*)::int as count from pairing_requests where invite_id = $1', [invite.id])
      expect(count).toBe(1)
    })

    it('takes the short code instead of the link, however it is typed, and spends both', async () => {
      const { owner } = await newFamily()
      const invite = await create(owner)
      const typed = ` ${invite.code.toLowerCase().replace(/-/g, ' ')} `
      expect((await redeem({ code: typed })).status).toBe(202)
      const again = await redeem({ invite: tokenOf(invite.link) })
      expect(again.status).toBe(410)
      expect(await again.json()).toMatchObject({ reason: 'used' })
    })

    it('does not accept a code as a token or a token as a code', async () => {
      const { owner } = await newFamily()
      const invite = await create(owner)
      expect((await redeem({ invite: invite.code })).status).toBe(400)
      expect((await redeem({ code: tokenOf(invite.link) })).status).toBe(400)
      expect((await redeem({ invite: { $ne: null } })).status).toBe(400)
      expect(await inviteStatus(owner, invite.id)).toBe('active')
    })

    it('answers the same device again when its first answer was lost, but nobody else', async () => {
      const { owner } = await newFamily()
      const invite = await create(owner)
      const deviceSecret = randomSecret()
      const first = await (await redeem({ invite: tokenOf(invite.link), deviceSecret })).json() as { requestId: string }
      const again = await redeem({ invite: tokenOf(invite.link), deviceSecret })
      expect(again.status).toBe(202)
      expect(await again.json()).toMatchObject({ requestId: first.requestId, inviterName: 'Evan' })
      expect((await redeem({ invite: tokenOf(invite.link) })).status).toBe(410)
    })

    it('tells an unapproved holder nothing about the family but the inviter, and only once redeemed', async () => {
      const { owner } = await newFamily()
      await sql(`update households set display_name = 'The Secretsons' where id = $1`, [owner.householdId])
      const invite = await create(owner, { label: 'Grandma' })
      const first = await (await redeem({ invite: tokenOf(invite.link) })).text()
      expect(Object.keys(JSON.parse(first)).sort()).toEqual(['expiresAt', 'fingerprint', 'inviterName', 'kind', 'requestId', 'status'])
      const second = await (await redeem({ invite: tokenOf(invite.link) })).text()
      expect(Object.keys(JSON.parse(second)).sort()).toEqual(['error', 'reason'])
      for (const text of [first, second]) expect(text).not.toMatch(/Secretsons|Nursery|Sam|Nana/)
      expect(second).not.toContain('Evan')
    })
  })

  describe('expired, used and cancelled', () => {
    const problem = async (invite: CreatedFamilyInvite) => {
      const byLink = await redeem({ invite: tokenOf(invite.link) })
      const byCode = await redeem({ code: invite.code })
      expect([byLink.status, byCode.status]).toEqual([410, 410])
      const reason = (await byLink.json() as { reason: string }).reason
      expect((await byCode.json() as { reason: string }).reason).toBe(reason)
      return reason
    }

    it('says which it is, and lists it that way', async () => {
      const { owner } = await newFamily()
      const expired = await create(owner)
      await sql(`update pairing_invites set expires_at = now() - interval '1 second' where id = $1`, [expired.id])
      const used = await create(owner)
      await ask(used)
      const cancelled = await create(owner)
      expect((await cancel(owner, cancelled.id)).status).toBe(200)
      expect(await problem(expired)).toBe('expired')
      expect(await problem(used)).toBe('used')
      expect(await problem(cancelled)).toBe('cancelled')
      expect((await (await redeem({ invite: randomSecret() })).json() as { reason: string }).reason).toBe('unknown')

      const statuses = Object.fromEntries((await list(owner)).invites.map(invite => [invite.id, invite.status]))
      expect(statuses).toMatchObject({ [expired.id]: 'expired', [used.id]: 'requested', [cancelled.id]: 'cancelled' })
      expect((await cancel(owner, expired.id)).status).toBe(409)
      expect((await cancel(owner, cancelled.id)).status).toBe(409)
    })

    it.each([[3600], [604_800]])('honours a %i second lifetime, and refuses any other', async seconds => {
      const { owner } = await newFamily()
      const invite = await create(owner, { expiresInSeconds: seconds })
      expect(Math.abs(Date.parse(invite.expiresAt) - Date.now() - seconds * 1000)).toBeLessThan(5000)
      for (const other of [0, -1, 604_801, '3600', 1e12]) {
        expect((await createRaw(owner, { kind: 'member', role: 'caregiver', expiresInSeconds: other })).status).toBe(400)
      }
    })

    it('keeps a request waiting for a day, then stops anyone approving it', async () => {
      const { owner } = await newFamily()
      const joining = await ask(await create(owner, { expiresInSeconds: 3600 }))
      expect(Date.parse(joining.expiresAt) - Date.now()).toBeGreaterThan(23.9 * 3_600_000)
      await sql(`update pairing_requests set expires_at = now() - interval '1 second' where id = $1`, [joining.requestId])
      expect(await (await status(joining.requestId, joining.deviceSecret)).json()).toEqual({ status: 'pending', expired: true })
      expect((await decide(owner, joining.requestId)).status).toBe(404)
      expect((await list(owner)).pending).toEqual([])
    })

    it('cancelling after someone asked turns their request down', async () => {
      const { owner } = await newFamily()
      const invite = await create(owner)
      const joining = await ask(invite)
      expect((await cancel(owner, invite.id)).status).toBe(200)
      expect(await (await status(joining.requestId, joining.deviceSecret)).json()).toEqual({ status: 'rejected', cancelled: true })
      expect((await decide(owner, joining.requestId)).status).toBe(404)
      expect(await inviteStatus(owner, invite.id)).toBe('cancelled')
    })

    it('never both approves and cancels when the two race', async () => {
      const { owner, admin } = await newFamily()
      for (let round = 0; round < 15; round++) {
        const invite = await create(owner)
        const joining = await ask(invite)
        const [approved, cancelled] = await Promise.all([decide(admin, joining.requestId), cancel(owner, invite.id)])
        expect([[200, 409], [404, 200], [410, 200]]).toContainEqual([approved.status, cancelled.status])
        const [{ devices }] = await sql('select count(*)::int as devices from devices where credential_hash = $1', [credentialHash(joining.deviceSecret)])
        expect(devices).toBe(approved.status === 200 ? 1 : 0)
      }
    })

    it('never leaves a live request behind when redeeming and cancelling race', async () => {
      const { owner } = await newFamily()
      for (let round = 0; round < 8; round++) {
        const invite = await create(owner)
        const [redeemed, cancelled] = await Promise.all([redeem({ invite: tokenOf(invite.link) }), cancel(owner, invite.id)])
        expect([202, 410]).toContain(redeemed.status)
        expect(cancelled.status).toBe(200)
      }
      expect((await list(owner)).pending).toEqual([])
    })
  })

  describe('removing someone while their invite is being used', () => {
    it('never deadlocks, and leaves nothing that can be approved', async () => {
      const { owner, nursery } = await newFamily()
      for (let round = 0; round < 8; round++) {
        const inviter = await pairInPerson(nursery, `Admin ${round}`)
        await setRole(inviter, 'admin')
        const invites = [await create(inviter), await create(inviter)]
        const [removed, ...redeemed] = await Promise.all([
          devicesEndpoint(call('DELETE', `/family-devices/${inviter.deviceId}`, auth(owner)), context()),
          ...invites.map(invite => redeem({ invite: tokenOf(invite.link) }))
        ])
        expect(removed.status).toBe(200)
        for (const answer of redeemed) expect([202, 410]).toContain(answer.status)
        // One that slipped in after the removal's snapshot can't be approved.
        for (const waiting of (await list(owner)).pending) expect((await decide(owner, waiting.id)).status).toBe(410)
        await sql(`delete from pairing_requests where household_id = $1 and status = 'pending'`, [owner.householdId])
      }
    })
  })

  describe('who may do what', () => {
    it('lets only the owner and admins invite, and only the owner invite an admin', async () => {
      const family = await newFamily()
      const attempt = async (who: keyof Family, role: string) => (await createRaw(family[who], {
        kind: 'member', role, ...(role === 'sitter' ? { accessExpiresAt: inHours(4) } : {})
      })).status
      const table: Record<string, number[]> = {}
      for (const who of ['owner', 'admin', 'caregiver', 'sitter', 'nursery'] as const) {
        table[who] = [await attempt(who, 'admin'), await attempt(who, 'caregiver'), await attempt(who, 'sitter')]
      }
      expect(table).toEqual({
        owner: [201, 201, 201],
        admin: [403, 201, 201],
        caregiver: [403, 403, 403],
        sitter: [403, 403, 403],
        nursery: [403, 403, 403]
      })
      const [{ count }] = await sql(`select count(*)::int as count from pairing_invites where household_id = $1 and purpose = 'member'`, [family.owner.householdId])
      expect(count).toBe(5)
    })

    it('never lets an invite grant ownership or an unknown role', async () => {
      const { owner } = await newFamily()
      for (const role of ['owner', 'monitor', '', null, ['admin'], undefined]) {
        expect((await createRaw(owner, { kind: 'member', role })).status).toBe(400)
      }
      for (const body of [null, [], 'member', {}, { kind: 'nursery_claim' }]) expect((await createRaw(owner, body)).status).toBe(400)
    })

    it('refuses anyone without a valid device credential', async () => {
      const { owner, admin } = await newFamily()
      const invite = await create(owner)
      const joining = await ask(invite)
      const forged = { ...owner, secret: randomSecret() }
      const removed = admin
      await sql('update members set removed_at = now() where id = (select member_id from devices where id = $1)', [removed.deviceId])
      for (const headers of [{}, auth(forged), auth(removed), { authorization: 'Device x.y' }] as Record<string, string>[]) {
        expect((await familyInvites(call('GET', '/family-invites', headers), context())).status).toBe(401)
        expect((await familyInvites(call('POST', '/family-invites', headers, { kind: 'member', role: 'caregiver' }), context())).status).toBe(401)
        expect((await familyInvites(call('DELETE', `/family-invites/${invite.id}`, headers), context())).status).toBe(401)
        expect((await requests(call('POST', `/pairing-requests/${joining.requestId}`, headers, { action: 'approve' }), context())).status).toBe(401)
      }
      expect(await inviteStatus(owner, invite.id)).toBe('requested')
    })

    it('keeps families apart', async () => {
      const mine = await newFamily()
      const theirs = await newFamily()
      const invite = await create(theirs.owner)
      expect((await cancel(mine.owner, invite.id)).status).toBe(404)
      const joining = await ask(invite)
      expect((await decide(mine.owner, joining.requestId)).status).toBe(404)
      const seen = await list(mine.owner)
      expect(seen.invites).toEqual([])
      expect(seen.pending).toEqual([])
      expect(await inviteStatus(theirs.owner, invite.id)).toBe('requested')
    })

    it('lets an admin see but not approve or cancel an admin invite; caregivers and sitters see nothing', async () => {
      const { owner, admin, caregiver, sitter } = await newFamily()
      const invite = await create(owner, { role: 'admin' })
      expect((await list(admin)).invites).toEqual([expect.objectContaining({ id: invite.id, canCancel: false })])
      expect((await cancel(admin, invite.id)).status).toBe(403)

      const joining = await ask(invite, 'Mallory')
      expect((await list(admin)).pending).toEqual([expect.objectContaining({ id: joining.requestId, role: 'admin', canDecide: false })])
      for (const who of [caregiver, sitter]) {
        const seen = await list(who)
        expect(seen).toMatchObject({ invites: [], pending: [], invitableRoles: [], nurseries: [] })
        expect((await cancel(who, invite.id)).status).toBe(404)
      }
      for (const who of [admin, caregiver, sitter]) expect((await decide(who, joining.requestId)).status).toBe(403)
      expect((await decide(owner, joining.requestId)).status).toBe(200)
      expect((await memberOf(await collect(joining))).access_role).toBe('admin')
    })

    it('does not let the invited person approve themself or read the request without their secret', async () => {
      const { owner } = await newFamily()
      const joining = await ask(await create(owner))
      const self = { deviceId: joining.requestId, secret: joining.deviceSecret } as DeviceCredential
      expect((await decide(self, joining.requestId)).status).toBe(401)
      expect((await status(joining.requestId, randomSecret())).status).toBe(404)
    })

    it('kills an invite when its sender is removed or can no longer grant it', async () => {
      const { owner, admin } = await newFamily()
      const demotedInvite = await create(admin)
      await setRole(admin, 'caregiver')
      const refused = await redeem({ invite: tokenOf(demotedInvite.link) })
      expect(refused.status).toBe(410)
      expect(await refused.json()).toMatchObject({ reason: 'unavailable' })

      await setRole(admin, 'admin')
      const joining = await ask(await create(admin))
      const unused = await create(admin)
      const removal = await devicesEndpoint(call('DELETE', `/family-devices/${admin.deviceId}`, auth(owner)), context())
      expect(removal.status).toBe(200)
      expect((await decide(owner, joining.requestId)).status).toBe(404)
      expect(await (await redeem({ invite: tokenOf(unused.link) })).json()).toMatchObject({ reason: 'cancelled' })
    })
  })

  describe('what an invite carries', () => {
    it('limits a new member to the chosen nurseries, and refuses nurseries that are not this family\'s', async () => {
      const { owner } = await newFamily()
      const other = await newFamily()
      const [{ id: second }] = await sql(
        `insert into monitors (household_id, room_name, display_name, sort_order) values ($1, new_monitor_room_name(), 'Maya', 1) returning id`, [owner.householdId])
      expect((await list(owner)).nurseries.map(nursery => nursery.displayName)).toEqual(['Nursery', 'Maya'])

      const joining = await ask(await create(owner, { nurseryIds: [second] }))
      expect((await list(owner)).pending[0].nurseryNames).toEqual(['Maya'])
      await decide(owner, joining.requestId)
      const scoped = await collect(joining)
      expect(scoped.monitorId).toBe(second)
      expect(await sql('select monitor_id from member_nurseries where member_id = $1', [(await memberOf(scoped)).id])).toEqual([{ monitor_id: second }])

      for (const nurseryIds of [[other.owner.monitorId], [second, other.owner.monitorId], ['nope'], 'all', [randomUUID()]]) {
        expect((await createRaw(owner, { kind: 'member', role: 'caregiver', nurseryIds })).status).toBe(400)
      }
      expect((await createRaw(owner, { kind: 'member', role: 'admin', nurseryIds: [second] })).status).toBe(400)
    })

    it('needs an end for a babysitter, only for a babysitter, and the invite never outlives it', async () => {
      const { owner } = await newFamily()
      for (const accessExpiresAt of [undefined, null, 'tonight', inHours(-1), inHours(24 * 400)]) {
        expect((await createRaw(owner, { kind: 'member', role: 'sitter', accessExpiresAt })).status).toBe(400)
      }
      expect((await createRaw(owner, { kind: 'member', role: 'caregiver', accessExpiresAt: inHours(4) })).status).toBe(400)

      const until = inHours(3)
      const invite = await create(owner, { role: 'sitter', accessExpiresAt: until, expiresInSeconds: 604_800 })
      expect(new Date(invite.expiresAt).toISOString()).toBe(until)
      const joining = await ask(invite, 'Riley')
      expect(new Date(joining.expiresAt).toISOString()).toBe(until)
      await decide(owner, joining.requestId)
      const member = await memberOf(await collect(joining))
      expect(member.access_role).toBe('sitter')
      expect(member.access_expires_at.toISOString()).toBe(until)
    })

    it('rejects a name that is too long or not text, and treats a blank one as none', async () => {
      const { owner } = await newFamily()
      expect((await createRaw(owner, { kind: 'member', role: 'caregiver', label: 'x'.repeat(41) })).status).toBe(400)
      expect((await createRaw(owner, { kind: 'member', role: 'caregiver', label: 7 })).status).toBe(400)
      const blank = await create(owner, { label: '   ' })
      expect((await list(owner)).invites.find(invite => invite.id === blank.id)?.label).toBeNull()
    })
  })

  describe('adding your own phone', () => {
    it('joins the same person, approved by them, for owners, admins and caregivers but not sitters', async () => {
      const { owner, admin, caregiver, sitter } = await newFamily()
      expect((await createRaw(sitter, { kind: 'device' })).status).toBe(403)
      expect((await list(sitter)).canAddOwnDevice).toBe(false)

      const invite = await (await createRaw(caregiver, { kind: 'device' })).json() as CreatedFamilyInvite
      expect(invite.link).toContain('&t=device')
      expect(Date.parse(invite.expiresAt) - Date.now()).toBeLessThanOrEqual(15 * 60_000)
      // It is the caregiver's own business: others can't cancel it or see it listed.
      expect((await list(owner)).invites).toEqual([])
      expect((await cancel(owner, invite.id)).status).toBe(404)
      expect((await list(caregiver)).invites).toEqual([expect.objectContaining({ id: invite.id, kind: 'device', canCancel: true })])

      const joining = await ask(invite, 'Nana iPad')
      expect(joining.kind).toBe('device')
      expect((await list(caregiver)).pending).toEqual([expect.objectContaining({ id: joining.requestId, purpose: 'device', memberName: 'Nana', canDecide: true })])
      expect((await decide(caregiver, joining.requestId)).status).toBe(200)
      const second = await collect(joining)
      expect((await memberOf(second)).id).toBe((await memberOf(caregiver)).id)

      const ownersPhone = await ask(await (await createRaw(owner, { kind: 'device' })).json() as CreatedFamilyInvite, 'Evan iPad')
      // An admin can't add a phone to the owner.
      expect((await list(admin)).pending).toEqual([expect.objectContaining({ id: ownersPhone.requestId, canDecide: false })])
      expect((await decide(admin, ownersPhone.requestId)).status).toBe(403)
    })
  })

  describe('rate limits', () => {
    it('stops a member after 20 invites a day', async () => {
      const { owner, admin } = await newFamily()
      for (let index = 0; index < 20; index++) await create(owner)
      expect((await createRaw(owner, { kind: 'member', role: 'caregiver' })).status).toBe(429)
      expect((await createRaw(admin, { kind: 'member', role: 'caregiver' })).status).toBe(201)
    })

    it('stops code guessing after 5 tries per address, while links still work', async () => {
      const { owner } = await newFamily()
      const invite = await create(owner)
      const ip = freshIp()
      const statuses = []
      for (let index = 0; index < 6; index++) statuses.push((await redeem({ code: 'RL-00000-00000' }, ip)).status)
      expect(statuses).toEqual([410, 410, 410, 410, 410, 429])
      expect((await redeem({ code: invite.code }, ip)).status).toBe(429)
      expect((await redeem({ invite: tokenOf(invite.link) }, ip)).status).toBe(202)
    })

    it('counts an IPv6 network once, so changing address inside it gives no more guesses', async () => {
      const guess = async (ip: string) => (await redeem({ code: 'RL-00000-00000' }, ip)).status
      const statuses = []
      for (const host of ['1', 'abcd:1', 'ffff:ffff:ffff:ffff', '0:0:0:2', '9']) {
        statuses.push(await guess(host.split(':').length === 4 ? `2001:db8:1:2:${host}` : `2001:db8:1:2::${host}`))
      }
      expect(statuses).toEqual([410, 410, 410, 410, 410])
      expect(await guess('2001:0db8:0001:0002:aaaa::1')).toBe(429)
      expect(await guess('2001:db8:1:3::1')).toBe(410)
      // An outsider moving around one network leaves the shared limit alone.
      expect((await sql(`select hits from api_rate_limits where key = 'redeem:global'`))[0].hits).toBe(6)
    })

    it('has a breaker across all addresses for codes only', async () => {
      const { owner } = await newFamily()
      const invite = await create(owner)
      await sql(`insert into api_rate_limits (key, window_started_at, hits) values ('redeem:global', now(), 300)`)
      const refused = await redeem({ code: invite.code })
      expect(refused.status).toBe(429)
      expect(await refused.json()).toEqual({ error: expect.stringContaining('Open the invitation link instead'), reason: 'use_link' })
      expect((await redeem({ invite: tokenOf(invite.link) })).status).toBe(202)
    })

    it('limits status checks for a remote request but not the 2-second polling of the in-person flow', async () => {
      const { owner, nursery } = await newFamily()
      const poll = async (requestId: string, secret: string) => {
        let last = 0
        for (let index = 0; index < 61; index++) last = (await status(requestId, secret)).status
        return last
      }
      const remote = await ask(await create(owner))
      expect(await poll(remote.requestId, remote.deviceSecret)).toBe(429)

      const { invite } = await (await pairingInvites(call('POST', '/pairing-invites', auth(nursery), {}), context())).json() as { invite: string }
      const deviceSecret = randomSecret()
      const redeemed = await (await redeem({ invite, deviceSecret })).json() as { requestId: string }
      // Exactly the shape older clients know.
      expect(Object.keys(redeemed).sort()).toEqual(['fingerprint', 'requestId', 'status'])
      expect(await poll(redeemed.requestId, deviceSecret)).toBe(200)
    })
  })

  // LiveKit as far as these functions see it: who is in which room. Closing a
  // room empties it, unless `failing`; people reconnect only when a test says so.
  const rooms = new Map<string, Map<string, string>>()
  const failing = { deletes: false }
  const enter = async (who: DeviceCredential, purpose = 'video'): Promise<string> => {
    const response = await media(who)
    expect(response.status).toBe(200)
    const { token, roomName } = await response.json() as { token: string; roomName: string }
    const { metadata } = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()) as { metadata: string }
    if (!rooms.has(roomName)) rooms.set(roomName, new Map())
    rooms.get(roomName)!.set(`${who.deviceId}:${purpose}`, metadata)
    return roomName
  }
  const connected = (who: DeviceCredential) => [...rooms].filter(([, people]) => [...people.keys()].some(id => id.startsWith(who.deviceId))).map(([room]) => room)
  const currentRoom = async (who: DeviceCredential) => (await sql('select room_name from monitors where id = $1', [who.monitorId]))[0].room_name as string
  const fakeLiveKit = () => {
    rooms.clear()
    failing.deletes = false
    liveKit.listRooms.mockImplementation(async () => [...rooms.keys()].map(name => ({ name })))
    liveKit.listParticipants.mockImplementation(async room => [...rooms.get(room) ?? []].map(([identity, metadata]) => ({ identity, metadata })))
    liveKit.deleteRoom.mockImplementation(async room => {
      if (failing.deletes) throw new Error('The operation was aborted due to timeout')
      if (!rooms.delete(room)) throw Object.assign(new Error('room not found'), { status: 404, code: 'not_found' })
    })
  }
  const runAt = (minute: number, hour = 20) => expireSitters(new Date(Date.UTC(2026, 11, 22, hour, minute, 10)))
  const joinSitter = async () => {
    const family = await newFamily()
    const joining = await ask(await create(family.owner, { role: 'sitter', accessExpiresAt: inHours(2) }), 'Riley')
    await decide(family.owner, joining.requestId)
    return { ...family, sitter: await collect(joining) }
  }
  /** Ends the sitter's window, in the database and in the metadata their connection carries. */
  const windowEnds = async (sitter: DeviceCredential) => {
    const ended = '2026-12-01T00:00:00.000Z'
    await sql('update members set access_expires_at = $2 where id = (select member_id from devices where id = $1)', [sitter.deviceId, ended])
    for (const people of rooms.values()) {
      for (const id of people.keys()) if (id.startsWith(sitter.deviceId)) people.set(id, JSON.stringify({ role: 'viewer', accessExpiresAt: ended }))
    }
  }

  describe('the code the approver types', () => {
    const wrongFor = (code: string, offset = 1) => String((Number(code.replace(' ', '')) + offset) % 1_000_000).padStart(6, '0')
    const errorOf = async (response: Response) => (await response.json() as { error: string }).error
    const requestStatus = async (id: string) => (await sql('select status::text as status from pairing_requests where id = $1', [id]))[0].status
    const kinds = ['member', 'device'] as const
    const waiting = async (kind: typeof kinds[number]) => {
      const family = await newFamily()
      const invite = kind === 'member' ? await create(family.owner) : await (await createRaw(family.owner, { kind })).json() as CreatedFamilyInvite
      return { ...family, joining: await ask(invite, 'New phone') }
    }

    it.each(kinds)('refuses a direct API call without the code, or with a wrong one, and approves with the right one (%s)', async kind => {
      const { owner, nursery, joining } = await waiting(kind)
      for (const who of [owner, nursery]) {
        for (const body of [{}, { code: null }, { code: '' }, { code: '12345' }, { code: 123456 }, { code: { $ne: '' } }, { code: '1'.repeat(5000) }]) {
          const response = await answer(who, joining.requestId, { action: 'approve', ...body })
          expect(response.status).toBe(400)
          expect(await errorOf(response)).toContain('six-digit code')
        }
      }
      const wrong = await answer(owner, joining.requestId, { action: 'approve', code: wrongFor(joining.fingerprint) })
      expect(wrong.status).toBe(403)
      // The incomplete ones above were not counted.
      expect(await errorOf(wrong)).toBe('That code doesn’t match. 4 tries left.')
      expect(await requestStatus(joining.requestId)).toBe('pending')
      expect((await answer(owner, joining.requestId, { action: 'approve', code: joining.fingerprint.replace(' ', '') })).status).toBe(200)
      expect((await media(await collect(joining))).status).toBe(200)
    })

    it.each(kinds)('never tells an approver the code, only the person joining (%s)', async kind => {
      const { owner, admin, nursery, joining } = await waiting(kind)
      expect(joining.fingerprint).toMatch(/^\d{3} \d{3}$/)
      const answers: string[] = []
      for (const who of [owner, admin, nursery]) {
        for (const client of ['riselight-ios; api=1', 'riselight-web; api=2']) {
          const headers = { ...auth(who), 'x-riselight-client': client }
          answers.push(await (await devicesEndpoint(call('GET', '/family-devices', headers), context())).text())
          if (who !== nursery) answers.push(await (await familyInvites(call('GET', '/family-invites', headers), context())).text())
        }
      }
      answers.push(await (await answer(owner, joining.requestId, { action: 'approve' })).text())
      answers.push(await (await answer(owner, joining.requestId, { action: 'approve', code: wrongFor(joining.fingerprint) })).text())
      answers.push(await (await requests(call('GET', `/pairing-requests/${joining.requestId}`, auth(owner)), context())).text())
      expect(answers.join()).toContain(joining.requestId)
      for (const text of answers) {
        expect(text).not.toContain('fingerprint')
        expect(text).not.toContain(joining.fingerprint)
        expect(text).not.toContain(joining.fingerprint.replace(' ', ''))
      }
    })

    it('turns the request down at the fifth wrong code, for that request only', async () => {
      const { owner, joining } = await waiting('member')
      const other = await ask(await create(owner), 'Grandpa')
      const said: string[] = []
      for (let offset = 1; offset <= 5; offset++) {
        said.push(await errorOf(await answer(owner, joining.requestId, { action: 'approve', code: wrongFor(joining.fingerprint, offset) })))
      }
      expect(said.slice(0, 4).map(text => text.match(/\d tr\w+ left/)?.[0])).toEqual(['4 tries left', '3 tries left', '2 tries left', '1 try left'])
      expect(said[4]).toBe('Too many wrong codes, so this request was turned down. Make a new invitation to try again.')
      expect((await decide(owner, joining.requestId)).status).toBe(404)
      expect(await (await status(joining.requestId, joining.deviceSecret)).json()).toEqual({ status: 'rejected' })
      expect((await decide(owner, other.requestId)).status).toBe(200)
    })

    it('counts tries sent at the same moment, by any approver', async () => {
      const { owner, admin, nursery, joining } = await waiting('member')
      const answers = await Promise.all(Array.from({ length: 24 }, (_, index) =>
        answer([owner, admin, nursery][index % 3], joining.requestId, { action: 'approve', code: wrongFor(joining.fingerprint, index + 1) })))
      expect(answers.filter(response => response.status === 403).length).toBeLessThanOrEqual(4)
      expect(await requestStatus(joining.requestId)).toBe('rejected')
    })

    it('stays shut at the limit even if turning the request down failed', async () => {
      const { owner, joining } = await waiting('member')
      await sql("insert into api_rate_limits (key, window_started_at, hits) values ($1, now() - interval '7 days', 5)", [`approve-code:${joining.requestId}`])
      expect((await decide(owner, joining.requestId)).status).toBe(410)
      expect(await requestStatus(joining.requestId)).toBe('rejected')
    })

    it('does not let someone who may not approve use up the tries', async () => {
      const { owner, caregiver, sitter, joining } = await waiting('member')
      const outsider = (await newFamily()).owner
      for (let index = 0; index < 6; index++) {
        for (const [who, expected] of [[caregiver, 403], [sitter, 403], [outsider, 404]] as const) {
          expect((await answer(who, joining.requestId, { action: 'approve', code: wrongFor(joining.fingerprint) })).status).toBe(expected)
        }
      }
      expect((await decide(owner, joining.requestId)).status).toBe(200)
    })

    it('needs no code to turn someone down, from any build', async () => {
      for (const client of ['riselight-ios; api=1', 'riselight-web; api=2']) {
        const { owner, joining } = await waiting('member')
        expect((await answer(owner, joining.requestId, { action: 'reject' }, { 'x-riselight-client': client })).status).toBe(200)
        expect(await requestStatus(joining.requestId)).toBe('rejected')
      }
    })

    it.each([
      ['riselight-ios; api=1', 'To approve this, update RiseLight, or use its website if you already watch there.'],
      ['riselight-web; api=1', 'To approve this, reload this page.']
    ])('tells a build that cannot send a code what to do (%s)', async (client, message) => {
      const { owner, joining } = await waiting('member')
      const response = await answer(owner, joining.requestId, { action: 'approve' }, { 'x-riselight-client': client })
      expect(response.status).toBe(400)
      expect(await errorOf(response)).toBe(message)
      expect(await requestStatus(joining.requestId)).toBe('pending')
      expect((await decide(owner, joining.requestId)).status).toBe(200)
    })

    it('leaves in-person pairing as it was, on old builds too', async () => {
      const { owner, nursery } = await newFamily()
      for (const [approver, client] of [[nursery, 'riselight-ios; api=1'], [nursery, 'riselight-ios; api=2'], [owner, 'riselight-ios; api=1']] as const) {
        const { invite } = await (await pairingInvites(call('POST', '/pairing-invites', auth(nursery), {}), context())).json() as { invite: string }
        const { requestId, fingerprint } = await (await redeem({ invite })).json() as { requestId: string; fingerprint: string }
        const headers = { ...auth(approver), 'x-riselight-client': client }
        const { pending } = await (await devicesEndpoint(call('GET', '/family-devices', headers), context())).json() as { pending: PairingRequest[] }
        expect(pending.find(request => request.id === requestId)?.fingerprint).toBe(fingerprint)
        expect((await answer(approver, requestId, { action: 'approve' }, { 'x-riselight-client': client })).status).toBe(200)
      }
    })
  })

  describe('babysitter access ending', () => {
    beforeEach(async () => {
      // Nobody left over from another test may count as expired.
      await sql('update members set removed_at = now() where access_expires_at <= now() and removed_at is null')
      fakeLiveKit()
    })

    it('does not touch the database while nobody could need it', async () => {
      const { nursery, sitter } = await joinSitter()
      await enter(nursery)
      const queries = vi.fn(async () => [])
      const quiet = async (minute: number) => {
        useQueryForTests(queries as never)
        try {
          expect(await runAt(minute)).toEqual({ expired: 0, closed: 0 })
        } finally {
          useQueryForTests(async (text, params) => (await pool.query(text, params)).rows, transactionsOn(pool))
        }
      }
      for (const minute of [0, 5, 10, 15]) await quiet(minute)
      const room = await enter(sitter)
      rooms.get(room)!.set('x', '')
      // The sitter's own window is still open at this time.
      rooms.get(room)!.set(`${sitter.deviceId}:video`, JSON.stringify({ role: 'viewer', accessExpiresAt: '2026-12-23T00:00:00Z' }))
      for (const minute of [5, 10, 20, 55]) await quiet(minute)
      expect(queries).not.toHaveBeenCalled()
    })

    it('ends an expired sitter\'s open view, and moves the nursery and parents to one new room', async () => {
      const { nursery, sitter, owner } = await joinSitter()
      const before = await enter(nursery)
      await enter(owner)
      await enter(sitter)
      await windowEnds(sitter)
      expect((await media(sitter)).status).toBe(401)
      expect(await runAt(5)).toEqual({ expired: 1, closed: 1 })
      expect(connected(sitter)).toEqual([])
      expect((await sql('select revoked_at from devices where id = $1', [sitter.deviceId]))[0].revoked_at).not.toBeNull()
      // A token LiveKit renewed for the sitter opens only the old room.
      const after = await enter(nursery)
      expect(after).not.toBe(before)
      expect(await enter(owner)).toBe(after)
      expect(await runAt(10)).toEqual({ expired: 0, closed: 0 })
    })

    it('tries again on the next run when the room could not be closed, and logs it', async () => {
      const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const { nursery, sitter, owner } = await joinSitter()
      const old = await enter(nursery)
      await enter(sitter)
      await windowEnds(sitter)
      failing.deletes = true
      await expect(runAt(5)).rejects.toThrow('still open')
      expect(connected(sitter)).toEqual([old])
      expect(log.mock.calls.flat().join(' ')).toContain('Closing a live room failed')
      expect(log.mock.calls.flat().join(' ')).not.toContain(old)
      // The access is already gone from the database: only the room gives it away.
      expect((await memberOf(sitter)).removed_at).not.toBeNull()
      await expect(runAt(10)).rejects.toThrow('still open')

      failing.deletes = false
      expect(await runAt(20)).toEqual({ expired: 0, closed: 1 })
      expect(connected(sitter)).toEqual([])
      expect(await enter(nursery)).toBe(await enter(owner))
    })

    it('fetches a nursery left behind in the old room, even after the sitter has gone', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const { nursery, sitter, owner } = await joinSitter()
      const old = await enter(nursery)
      await enter(sitter)
      await windowEnds(sitter)
      failing.deletes = true
      await expect(runAt(5)).rejects.toThrow()
      rooms.get(old)!.delete(`${sitter.deviceId}:video`)
      // A reconnecting parent is sent to the new room, and finds nobody there.
      const empty = await enter(owner)
      expect(connected(nursery)).toEqual([old])
      failing.deletes = false
      expect(await runAt(10)).toEqual({ expired: 0, closed: 1 })
      expect(connected(nursery)).toEqual([])
      expect(connected(owner)).toEqual([empty])
      expect(await enter(nursery)).toBe(empty)
    })

    it('goes by the database, not the metadata: an extended window is left alone', async () => {
      const { nursery, sitter } = await joinSitter()
      const room = await enter(nursery)
      await enter(sitter)
      await windowEnds(sitter)
      await sql('update members set access_expires_at = $2 where id = (select member_id from devices where id = $1)', [sitter.deviceId, inHours(2)])
      expect(await runAt(5)).toEqual({ expired: 0, closed: 0 })
      expect(connected(sitter)).toEqual([room])
    })

    it('tidies up once a day without dropping anyone when the expired sitter is not connected', async () => {
      const { nursery, sitter, owner } = await joinSitter()
      const second = await ask(await create(owner), 'Someone')
      // What the sitter left behind: a request to add a phone to them.
      await sql(`update pairing_invites set target_member_id = (select member_id from devices where id = $1), purpose = 'device', grant_role = null
                  where id = (select invite_id from pairing_requests where id = $2)`, [sitter.deviceId, second.requestId])
      const room = await enter(nursery)
      await enter(owner)
      await windowEnds(sitter)
      expect(await runAt(3, 9)).toEqual({ expired: 1, closed: 0 })
      expect(await currentRoom(owner)).toBe(room)
      expect(connected(owner)).toEqual([room])
      expect(connected(nursery)).toEqual([room])
      expect(liveKit.deleteRoom).not.toHaveBeenCalled()

      const { id, removed_at: removed } = await memberOf(sitter)
      expect(removed).not.toBeNull()
      expect((await sql('select revoked_at from devices where id = $1', [sitter.deviceId]))[0].revoked_at).not.toBeNull()
      expect((await sql('select status from pairing_requests where id = $1', [second.requestId]))[0].status).toBe('rejected')
      expect((await sql('select kind from family_events where subject_member_id = $1 and kind = $2', [id, 'sitter_expired']))).toHaveLength(1)
    })

    it('runs the daily tidy-up with nobody connected, or LiveKit unreachable', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const { sitter } = await joinSitter()
      await windowEnds(sitter)
      expect(await runAt(3)).toEqual({ expired: 0, closed: 0 })
      liveKit.listRooms.mockRejectedValue(new Error('down'))
      expect(await runAt(2, 9)).toEqual({ expired: 1, closed: 0 })
      expect((await memberOf(sitter)).removed_at).not.toBeNull()
    })

    it('closes only the room that holds the expired sitter', async () => {
      const mine = await joinSitter()
      const theirs = await joinSitter()
      await enter(mine.nursery)
      await enter(mine.sitter)
      const kept = await enter(theirs.nursery)
      await windowEnds(mine.sitter)
      await windowEnds(theirs.sitter)
      expect(await runAt(5)).toEqual({ expired: 2, closed: 1 })
      expect(await currentRoom(theirs.owner)).toBe(kept)
      expect(connected(theirs.nursery)).toEqual([kept])
    })

    it.each(['has just finished', 'is changing the room right now'])('gives the nursery one new room when an overlapping run %s', async overlap => {
      const { nursery, sitter } = await joinSitter()
      const old = await enter(nursery)
      await enter(sitter)
      await windowEnds(sitter)
      const plain = async (text: string, params?: unknown[]) => (await pool.query(text, params)).rows
      let moved = ''
      // This run has seen the sitter in the old room, and is about to change it.
      useQueryForTests(async (text, params) => {
        if (!text.includes('rotate_nursery_rooms')) return await plain(text, params) as never
        useQueryForTests(plain as never, transactionsOn(pool))
        if (overlap === 'has just finished') {
          expect(await runAt(5)).toEqual({ expired: 0, closed: 1 })
          moved = await enter(nursery)
          return await plain(text, params) as never
        }
        const other = await pool.connect()
        try {
          await other.query('begin')
          await other.query('select rotate_nursery_rooms(array[$1::uuid])', [nursery.monitorId])
          moved = (await other.query('select room_name from monitors where id = $1', [nursery.monitorId])).rows[0].room_name
          const waiting = plain(text, params)
          await new Promise(resolve => setTimeout(resolve, 200))
          await other.query('commit')
          return await waiting as never
        } finally {
          other.release()
        }
      })
      try {
        expect(await runAt(5)).toEqual({ expired: 1, closed: 1 })
      } finally {
        useQueryForTests(plain as never, transactionsOn(pool))
      }
      expect(moved).not.toBe(old)
      expect(await currentRoom(nursery)).toBe(moved)
      expect(connected(sitter)).toEqual([])
      expect(await enter(nursery)).toBe(moved)
    })

    it('never closes a room of devices this database does not know', async () => {
      rooms.set('another-environment', new Map([[`${randomUUID()}:video`, '{"role":"viewer"}'], ['stranger', '']]))
      expect(await runAt(0)).toEqual({ expired: 0, closed: 0 })
      expect(rooms.has('another-environment')).toBe(true)
    })
  })

  describe('revoking from the family list', () => {
    beforeEach(fakeLiveKit)
    const revoke = (who: DeviceCredential, id: string) => devicesEndpoint(call('DELETE', `/family-devices/${id}`, auth(who)), context())
    const remove = (who: DeviceCredential, id: string) => devicesEndpoint(call('DELETE', `/family-devices?member=${id}`, auth(who)), context())
    const devicesOf = async (who: DeviceCredential) =>
      (await (await devicesEndpoint(call('GET', '/family-devices', auth(who)), context())).json() as { devices: FamilyDevice[] }).devices
    const addPhone = async (who: DeviceCredential, name: string) => {
      const joining = await ask(await (await createRaw(who, { kind: 'device' })).json() as CreatedFamilyInvite, name)
      expect((await decide(who, joining.requestId)).status).toBe(200)
      return await collect(joining)
    }

    it('retries a room that would not close, says so, and leaves the rest to the scheduled run', async () => {
      const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const { nursery, owner, caregiver } = await newFamily()
      const old = await enter(nursery)
      await enter(caregiver)
      failing.deletes = true
      const response = await revoke(owner, caregiver.deviceId)
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ revoked: true, disconnected: false })
      expect(liveKit.deleteRoom).toHaveBeenCalledTimes(2)
      expect(log).toHaveBeenCalled()
      expect(connected(caregiver)).toEqual([old])

      failing.deletes = false
      // Nothing in LiveKit says this phone was revoked: the quarter-hour check finds it.
      expect(await runAt(15)).toEqual({ expired: 0, closed: 1 })
      expect(connected(caregiver)).toEqual([])
      expect(await enter(nursery)).toBe(await enter(owner))
    })

    it('succeeds on the second try, and counts a room that is already gone as closed', async () => {
      const { nursery, owner, caregiver, sitter } = await newFamily()
      await enter(nursery)
      await enter(caregiver)
      liveKit.deleteRoom.mockRejectedValueOnce(new Error('timeout'))
      expect(await (await revoke(owner, caregiver.deviceId)).json()).toEqual({ revoked: true, disconnected: true })
      expect(connected(caregiver)).toEqual([])
      expect(await (await revoke(owner, sitter.deviceId)).json()).toEqual({ revoked: true, disconnected: true })
    })

    it('says whose phone each one is, and removing the person ends all of them at once', async () => {
      const { nursery, owner, caregiver } = await newFamily()
      const tablet = await addPhone(caregiver, 'Nana iPad')
      const { id: nana } = await memberOf(caregiver)
      const listed = (await devicesOf(owner)).filter(device => device.memberId === nana)
      expect(listed.map(device => [device.displayName, device.memberName, device.canRemoveMember])).toEqual([['Nana', 'Nana', true], ['Nana iPad', 'Nana', true]])

      await enter(nursery)
      await enter(caregiver)
      await enter(tablet)
      // Revoking one phone is only that phone.
      expect((await revoke(owner, caregiver.deviceId)).status).toBe(200)
      expect((await media(caregiver)).status).toBe(401)
      await enter(tablet)

      expect(await (await remove(owner, nana)).json()).toEqual({ revoked: true, disconnected: true })
      expect(connected(tablet)).toEqual([])
      expect((await media(tablet)).status).toBe(401)
      expect((await remove(owner, nana)).status).toBe(404)
    })

    it('lets only those who manage a person remove them', async () => {
      const family = await newFamily()
      const other = await newFamily()
      const ids = Object.fromEntries(await Promise.all(
        (['owner', 'admin', 'caregiver', 'sitter'] as const).map(async role => [role, (await memberOf(family[role])).id as string])
      ))
      const attempt = async (who: DeviceCredential, role: string) => (await remove(who, ids[role])).status
      expect(await attempt(family.caregiver, 'sitter')).toBe(403)
      expect(await attempt(family.sitter, 'caregiver')).toBe(403)
      expect(await attempt(family.nursery, 'caregiver')).toBe(403)
      expect(await attempt(family.admin, 'owner')).toBe(403)
      expect(await attempt(family.admin, 'admin')).toBe(400)
      expect(await attempt(family.owner, 'owner')).toBe(400)
      expect(await attempt(other.owner, 'caregiver')).toBe(404)
      expect((await remove(family.owner, 'nonsense')).status).toBe(400)
      const flags = (await devicesOf(family.admin)).map(device => [device.accessRole, device.canRemoveMember])
      expect(flags).toEqual([['owner', false], ['admin', false], ['caregiver', true], ['sitter', true]])
      expect(await attempt(family.admin, 'caregiver')).toBe(200)
      expect(await attempt(family.owner, 'admin')).toBe(200)
    })
  })
})
