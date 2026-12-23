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
import type { CreatedFamilyInvite, DeviceCredential, FamilyInvitesResponse, MemberRole, PairingRequest } from '../types/monitor'
import { migrate } from '../scripts/lib/migrations.mjs'

const url = process.env.MONITOR_TEST_DATABASE_URL
const schema = `family_invites_${randomUUID().replace(/-/g, '')}`
let pool: pg.Pool
let ipCounter = 0

const freshIp = () => `10.${++ipCounter >> 8}.${ipCounter & 255}.1`
const context = (ip = freshIp()) => ({ ip }) as never
const auth = (credential: DeviceCredential) => ({ authorization: `Device ${credential.deviceId}.${credential.secret}` })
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

const decide = (approver: DeviceCredential, requestId: string, action: 'approve' | 'reject' = 'approve') =>
  requests(call('POST', `/pairing-requests/${requestId}`, auth(approver), { action }), context())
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
    useQueryForTests(async (text, params) => (await pool.query(text, params)).rows)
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
        role: 'caregiver', purpose: 'member', fingerprint: joining.fingerprint, canDecide: true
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
        useQueryForTests(async (text, params) => (await pool.query(text, params)).rows)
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
      expect((await list(caregiver)).pending).toEqual([expect.objectContaining({ id: joining.requestId, purpose: 'device', canDecide: true })])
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

    it('has a breaker across all addresses for codes only', async () => {
      const { owner } = await newFamily()
      const invite = await create(owner)
      await sql(`insert into api_rate_limits (key, window_started_at, hits) values ('redeem:global', now(), 300)`)
      expect((await redeem({ code: invite.code })).status).toBe(429)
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

  describe('babysitter access ending', () => {
    const joinSitter = async () => {
      const family = await newFamily()
      const joining = await ask(await create(family.owner, { role: 'sitter', accessExpiresAt: inHours(2) }), 'Riley')
      await decide(family.owner, joining.requestId)
      const sitter = await collect(joining)
      return { ...family, sitter }
    }
    const metadataOf = async (credential: DeviceCredential) => {
      const { token } = await (await media(credential)).json() as { token: string }
      return (JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()) as { metadata: string }).metadata
    }
    const quietHour = new Date('2026-12-22T20:03:00Z')

    it('does not touch the database while nobody expired is connected', async () => {
      const { sitter } = await joinSitter()
      const metadata = await metadataOf(sitter)
      liveKit.listRooms.mockResolvedValue([{ name: 'room' }])
      liveKit.listParticipants.mockResolvedValue([{ identity: `${sitter.deviceId}:video`, metadata }, { identity: 'n', metadata: '{"role":"monitor"}' }, { identity: 'x', metadata: '' }])
      const queries = vi.fn(async () => [])
      useQueryForTests(queries as never)
      try {
        expect(await expireSitters(new Date(Date.now() + 60_000))).toBe(0)
      } finally {
        useQueryForTests(async (text, params) => (await pool.query(text, params)).rows)
      }
      expect(queries).not.toHaveBeenCalled()
    })

    it('ends an expired sitter\'s open connection and nobody else\'s access', async () => {
      const { sitter, owner } = await joinSitter()
      const [{ room_name: room }] = await sql('select room_name from monitors where id = $1', [owner.monitorId])
      const ended = new Date(Date.now() - 1000).toISOString()
      await sql('update members set access_expires_at = $2 where id = (select member_id from devices where id = $1)', [sitter.deviceId, ended])
      expect((await media(sitter)).status).toBe(401)

      liveKit.listRooms.mockResolvedValue([{ name: room }])
      liveKit.listParticipants.mockResolvedValue([{ identity: `${sitter.deviceId}:video`, metadata: JSON.stringify({ role: 'viewer', accessExpiresAt: ended }) }])
      expect(await expireSitters(new Date(Math.max(Date.now(), quietHour.getTime())))).toBeGreaterThanOrEqual(1)
      expect(liveKit.deleteRoom).toHaveBeenCalledWith(room)
      expect((await sql('select revoked_at from devices where id = $1', [sitter.deviceId]))[0].revoked_at).not.toBeNull()
      expect((await media(owner)).status).toBe(200)
    })

    it('sweeps once a day even with nobody connected', async () => {
      const { sitter } = await joinSitter()
      await sql(`update members set access_expires_at = now() - interval '1 second' where id = (select member_id from devices where id = $1)`, [sitter.deviceId])
      liveKit.listRooms.mockResolvedValue([])
      expect(await expireSitters(quietHour)).toBe(0)
      expect(await expireSitters(new Date('2026-12-22T09:02:00Z'))).toBeGreaterThanOrEqual(1)
      expect((await memberOf(sitter)).removed_at).not.toBeNull()
    })
  })
})
