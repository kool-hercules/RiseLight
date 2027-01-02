// The limit to how many families watch for free, on a real Postgres. Runs only when
// MONITOR_TEST_DATABASE_URL points at a disposable database.
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { useQueryForTests } from '../netlify/functions/_lib/db'
import { describeHomeFamilies, homeFamiliesLimit, USUAL_LIMIT } from '../netlify/functions/_lib/homeFamilies'
import { runScheduled } from '../netlify/functions/expire-sitters'
import { credentialHash } from '../netlify/functions/_lib/server'
import bootstrap from '../netlify/functions/monitor-bootstrap'
import pairingInvites from '../netlify/functions/pairing-invites'
import redeem from '../netlify/functions/pairing-redeem'
import pairingRequests from '../netlify/functions/pairing-requests'
import mediaToken from '../netlify/functions/media-token'
import connectionTicket from '../netlify/functions/connection-ticket'
import { migrate } from '../scripts/lib/migrations.mjs'
import { randomSecret } from '../utils/monitorSecurity'
import { transactionsOn } from './helpers/transactionsOn'

// Postgres on a busy CI machine: a test can take longer than the usual 5 seconds.
vi.setConfig({ testTimeout: 20_000 })
afterEach(() => { vi.unstubAllEnvs() })

it('is logged once a day, with the numbers alone', async () => {
  vi.stubEnv('LIVEKIT_HOUSEHOLDS', randomUUID())
  vi.stubEnv('HOME_FAMILIES_LIMIT', '10')
  const said = ['log', 'warn', 'error'].map(level => vi.spyOn(console, level as 'log').mockImplementation(() => undefined))
  useQueryForTests((async (text: string) => text.includes('as active') ? [{ active: 8, recent: 3 }] : text.includes('as real') ? [{ real: 1 }] : text.includes('from monitors') ? [] : [{ expired: 0 }]) as never)
  await runScheduled(new Date('2027-01-02T09:00:10Z'))
  await runScheduled(new Date('2027-01-02T10:00:10Z'))
  useQueryForTests(null)
  expect(said[0]!.mock.calls).toEqual([['LiveKit is limited to 1 approved families']])
  expect(said[1]!.mock.calls).toEqual([['Free families in the last 30 days: 8 of 10, 3 of them new this week. NEARLY FULL: 2 left']])
  vi.restoreAllMocks()
})

describe('the setting', () => {
  it.each([[undefined, USUAL_LIMIT], ['', USUAL_LIMIT], ['lots', USUAL_LIMIT], ['-1', USUAL_LIMIT], [' 40 ', 40], ['0', 0]])('%j means %i', (value, limit) => {
    vi.stubEnv('HOME_FAMILIES_LIMIT', value)
    expect(homeFamiliesLimit()).toBe(limit)
  })
})

const url = process.env.MONITOR_TEST_DATABASE_URL
const schema = `home_limit_${randomUUID().replace(/-/g, '')}`
let pool: pg.Pool
let address = 0
interface Credential { deviceId: string; secret: string }

const post = async (handler: typeof redeem, path: string, body: unknown, credential?: Credential) => {
  const response = await handler(new Request(`https://riselight.test${path}`, {
    method: 'POST', body: JSON.stringify(body),
    headers: {
      'content-type': 'application/json', 'x-riselight-client': 'riselight-web; api=3',
      ...(credential && { authorization: `Device ${credential.deviceId}.${credential.secret}` })
    }
  }), { ip: `10.7.${address >> 8}.${address++ & 255}` } as never)
  return { status: response.status, body: await response.json() as Record<string, any> }
}

describe.skipIf(!url)('room for new families, on Postgres', () => {
  const sql = async (text: string, params: unknown[] = []) => (await pool.query(text, params)).rows
  const newIpad = async () => {
    const ipad = (await post(bootstrap, '/monitor-bootstrap', { displayName: 'Maya' })).body.credential as Credential
    const [{ household_id }] = await sql('select household_id from devices where id = $1', [ipad.deviceId])
    return { ipad, household: household_id as string }
  }
  type Ipad = Awaited<ReturnType<typeof newIpad>>
  const code = async ({ ipad }: Ipad): Promise<string> => (await post(pairingInvites, '/pairing-invites', {}, ipad)).body.invite
  const join = async (ipad: Ipad, invite?: string) =>
    post(redeem, '/pairing-invites/redeem', { invite: invite ?? await code(ipad), deviceName: 'Sam', deviceSecret: randomSecret() })
  const linkPhone = async ({ household }: Ipad, seen = '0 days', gone = false): Promise<void> => {
    const [member] = await sql(`insert into members (household_id, display_name, access_role) values ($1, 'Sam', 'owner') returning id`, [household])
    await sql(`insert into devices (household_id, monitor_id, member_id, display_name, kind, credential_hash, last_seen_at, revoked_at)
      select $1, id, $2, 'Phone', 'member', $3, now() - $4::interval, case when $5 then now() end from monitors where household_id = $1`,
    [household, member.id, credentialHash(randomSecret()), seen, gone])
    await sql(`update devices set last_seen_at = now() - $2::interval where household_id = $1 and kind = 'nursery'`, [household, seen])
  }
  const family = async (seen?: string) => {
    const ipad = await newIpad()
    await linkPhone(ipad, seen)
    return ipad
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
    await pool.query(`drop schema ${schema} cascade`)
    await pool.end()
  })
  let ours: Ipad
  beforeEach(async () => {
    vi.stubEnv('CREDENTIAL_PEPPER', 'integration-test-pepper-with-enough-entropy')
    await sql('truncate households cascade')
    ours = await family()
    vi.stubEnv('LIVEKIT_HOUSEHOLDS', ours.household)
    vi.stubEnv('HOME_FAMILIES_LIMIT', '1')
  })

  it('links the first phone of a new family while there is room', async () => {
    expect((await join(await newIpad())).status).toBe(202)
  })

  it('tells a new family kindly once it is full, and leaves its invitation good for later', async () => {
    await family()
    const ipad = await newIpad()
    const invite = await code(ipad)
    const { status, body } = await join(ipad, invite)
    // With a `reason`, or 429, older apps would say something else.
    expect([status, body]).toEqual([403, { error: expect.stringMatching(/can’t take new families right now.*night light works as always/) }])
    vi.stubEnv('HOME_FAMILIES_LIMIT', '2')
    expect((await join(ipad, invite)).status).toBe(202)
  })

  it('never stops a family that has had a phone, also after it left', async () => {
    const [one, left] = [await family(), await newIpad()]
    await linkPhone(left, '0 days', true)
    vi.stubEnv('HOME_FAMILIES_LIMIT', '0')
    for (const ipad of [one, left]) expect((await join(ipad)).status).toBe(202)
  })

  it('never stops an approved family, and doesn’t count it', async () => {
    const approved = await newIpad()
    vi.stubEnv('LIVEKIT_HOUSEHOLDS', `${ours.household}, ${approved.household}`)
    vi.stubEnv('HOME_FAMILIES_LIMIT', '0')
    expect((await join(approved)).status).toBe(202)
    expect((await join(ours)).status).toBe(202)
    expect(await describeHomeFamilies()).toEqual({ text: 'Free families in the last 30 days: 0 of 0, 0 of them new this week. FULL: new ones are turned away', warn: true })
  })

  it('counts only families that use it', async () => {
    await family('31 days')
    await newIpad()
    expect((await join(await newIpad())).status).toBe(202)
    await family('29 days')
    expect((await join(await newIpad())).status).toBe(403)
    expect(await describeHomeFamilies()).toEqual({ text: 'Free families in the last 30 days: 1 of 1, 1 of them new this week. FULL: new ones are turned away', warn: true })
    vi.stubEnv('HOME_FAMILIES_LIMIT', '4')
    expect(await describeHomeFamilies()).toEqual({ text: 'Free families in the last 30 days: 1 of 4, 1 of them new this week. NEARLY FULL: 3 left', warn: true })
    vi.stubEnv('HOME_FAMILIES_LIMIT', undefined)
    expect(await describeHomeFamilies()).toEqual({ text: 'Free families in the last 30 days: 1 of 10, 1 of them new this week', warn: false })
  })

  it('counts a phone from when it was linked, also before it was ever used', async () => {
    const ipad = await family()
    await sql(`update devices set last_seen_at = null where household_id = $1`, [ipad.household])
    expect((await join(await newIpad())).status).toBe(403)
    await sql(`update devices set created_at = now() - interval '31 days' where household_id = $1`, [ipad.household])
    expect((await join(await newIpad())).status).toBe(202)
  })

  it('looks again when the phone is approved, for all who asked while there was a place', async () => {
    const [one, two] = [await newIpad(), await newIpad()]
    const [first, second] = [await join(one), await join(two)]
    const approve = (ipad: Ipad, { body }: typeof first) => post(pairingRequests as never, `/pairing-requests/${body.requestId}`, { action: 'approve' }, ipad.ipad)
    expect((await approve(one, first)).body).toMatchObject({ status: 'approved' })
    expect(await approve(two, second)).toEqual({ status: 409, body: { error: expect.stringMatching(/can’t take new families/) } })
    vi.stubEnv('HOME_FAMILIES_LIMIT', '2')
    expect((await approve(two, second)).body).toMatchObject({ status: 'approved' })
  })

  it('gives an iPad its line once there is a place or a phone, and not before', async () => {
    vi.stubEnv('CONNECTION_SIGNING_KEY', generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64url'))
    vi.stubEnv('CONNECTION_SERVICE_URL', 'http://127.0.0.1:9')
    const ipad = await newIpad()
    const asked = async () => [(await post(mediaToken as never, '/media-token', {}, ipad.ipad)).body.waitsForPhone ?? false, (await post(connectionTicket as never, '/connection-ticket', {}, ipad.ipad)).body.enabled]
    expect(await asked()).toEqual([false, true])
    vi.stubEnv('HOME_FAMILIES_LIMIT', '0')
    expect(await asked()).toEqual([true, false])
    await linkPhone(ipad)
    expect(await asked()).toEqual([false, true])
  })

  it('changes nothing while LiveKit is open to all', async () => {
    vi.stubEnv('LIVEKIT_HOUSEHOLDS', '')
    vi.stubEnv('HOME_FAMILIES_LIMIT', '0')
    expect((await join(await newIpad())).status).toBe(202)
  })

  it('says what is wrong with an invitation nobody can use, full or not', async () => {
    vi.stubEnv('HOME_FAMILIES_LIMIT', '0')
    expect((await join(ours, randomSecret())).body.reason).toBe('unknown')
  })
})
