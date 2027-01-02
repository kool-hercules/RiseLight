// Replacing the key behind every device's link (docs/KEYS.md), step by step and
// with each mistake, against a real Postgres. Runs only when
// MONITOR_TEST_DATABASE_URL points at a disposable database.
import { generateKeyPairSync } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('livekit-server-sdk', async original => ({
  ...await original<typeof import('livekit-server-sdk')>(),
  RoomServiceClient: class {
    listParticipants = async () => []
    listRooms = async () => []
    deleteRoom = async () => undefined
  }
}))

import { credentialHash, credentialKeys, numberOf } from '../netlify/functions/_lib/credentialKeys'
import { familyChanges, SETTLED_AFTER_MS, useMarksForTests } from '../netlify/functions/_lib/familyMark'
import { NO_PLACE } from '../netlify/functions/_lib/homeFamilies'
import { PASS_LIFETIME_MS } from '../netlify/functions/_lib/nurseryPass'
import { useStartForTests } from '../netlify/functions/_lib/newDevices'
import { runScheduled } from '../netlify/functions/expire-sitters'
import familyInvites from '../netlify/functions/family-invites'
import mediaToken from '../netlify/functions/media-token'
import bootstrap from '../netlify/functions/monitor-bootstrap'
import noticeSettings from '../netlify/functions/notice-settings'
import nurseries from '../netlify/functions/nurseries'
import nurseryClaims from '../netlify/functions/nursery-claims'
import pairingInvites from '../netlify/functions/pairing-invites'
import redeem from '../netlify/functions/pairing-redeem'
import pairingRequests from '../netlify/functions/pairing-requests'
import roomNotice from '../netlify/functions/room-notice'
import signInCallback from '../netlify/functions/sign-in-callback'
import signInFinish from '../netlify/functions/sign-in-finish'
import signInStart from '../netlify/functions/sign-in-start'
import { describeKey, newKey } from '../scripts/lib/credential-key.mjs'
import { randomSecret } from '../utils/monitorSecurity'
import { ask, familyOnPostgres, type Device } from './helpers/familyOnPostgres'
import { fakeMarks } from './helpers/fakeMarks'

vi.setConfig({ testTimeout: 20_000 })

const url = process.env.MONITOR_TEST_DATABASE_URL
const OLD = 'the-first-key-with-enough-entropy'
const WRONG = 'some-other-key-with-enough-entropy'
const NEW = newKey()
const MARK = /mark (\w{8})/.exec(describeKey(NEW).text)![1]

/** What a deploy comes with. */
const deploy = (key = '', next = '', use = '') => {
  vi.stubEnv('CREDENTIAL_PEPPER', key)
  vi.stubEnv('CREDENTIAL_PEPPER_NEXT', next)
  vi.stubEnv('CREDENTIAL_PEPPER_USE_NEXT', use)
}
const before = () => deploy(OLD)
const accepted = () => deploy(OLD, NEW)
const moving = () => deploy(OLD, NEW, '1')
const done = () => deploy(NEW)

describe.skipIf(!url)('replacing the credential key', () => {
  let db: Awaited<ReturnType<typeof familyOnPostgres>>
  const errors = vi.spyOn(console, 'error')
  const logs = vi.spyOn(console, 'log')
  const open = async (device: Pick<Device, 'deviceId' | 'secret'>) => (await ask(mediaToken, '/media-token', { as: device, body: {} })).status
  const keyOf = async ({ deviceId }: Pick<Device, 'deviceId'>) => {
    const [{ credential_hash: hash }] = await db.sql('select credential_hash from devices where id = $1', [deviceId])
    return hash.startsWith(`${MARK}:`) ? 'new' : /^[0-9a-f]{64}$/.test(hash) ? 'old' : hash
  }
  const unseenFor = (device: Device, days: number) =>
    db.sql('update devices set last_seen_at = now() - make_interval(days => $2) where id = $1', [device.deviceId, days])
  const longLinked = (...devices: Device[]) =>
    db.sql("update devices set created_at = now() - interval '2 days' where id = any($1)", [devices.map(({ deviceId }) => deviceId)])
  const firstKeyKnown = async () => (await db.sql("select hits from api_rate_limits where key = 'credential-key:first'"))[0]?.hits ?? null
  const begin = async (deviceSecret: string): Promise<string> => {
    const { url: to } = (await ask(signInStart, '/account-sign-in', { body: { provider: 'google', deviceSecret } })).body
    return new URL(to).searchParams.get('state')!
  }
  /** Google itself isn't asked here: what it would have proven is filled in. */
  const signIn = async (subject: string) => {
    const [deviceSecret, completion] = [randomSecret(), randomSecret()]
    await begin(deviceSecret)
    await db.sql('update account_sign_ins set subject = $3, completion_hash = $1 where device_secret_hash = $2',
      [credentialHash(`sign-in-completion:${completion}`), credentialHash(deviceSecret), subject])
    const { body } = await ask(signInFinish, '/account-sign-in/finish', { body: { deviceSecret, completion, deviceName: 'New phone' } })
    expect(body.status).toBe('signed_in')
    return body.credential as Device & { householdId: string }
  }
  /** Two rooms, both parents and a babysitter, all at home with the old key. */
  const household = async () => {
    const home = await db.addFamily('Maya', 'Leo')
    const [owner, caregiver, sitter] = [
      await db.addMember(home, 'owner'), await db.addMember(home, 'caregiver'),
      await db.addMember(home, 'sitter', new Date(Date.now() + 3_600_000).toISOString())
    ]
    const all = [...home.rooms.map(({ camera }) => camera), owner, caregiver, sitter]
    await longLinked(...all)
    for (const device of all) expect(await open(device)).toBe(200)
    return { home, owner, caregiver, sitter, all, ipad: home.rooms[0].camera }
  }

  beforeAll(async () => {
    useStartForTests('infinity')
    db = await familyOnPostgres(url!)
  })
  afterAll(() => db.close())
  beforeEach(async () => {
    for (const [name, value] of Object.entries({
      LIVEKIT_URL: 'wss://riselight-test.livekit.cloud', LIVEKIT_API_KEY: 'test-key', LIVEKIT_API_SECRET: 'test-secret-that-is-long-enough-for-hmac',
      URL: 'https://riselight.test', GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 'secret'
    })) vi.stubEnv(name, value)
    errors.mockReset().mockImplementation(() => undefined)
    logs.mockReset().mockImplementation(() => undefined)
    before()
    await db.sql('truncate households, accounts, api_rate_limits, account_sign_ins cascade')
  })
  afterEach(() => {
    useMarksForTests(null)
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })

  it('keeps everybody in from the first step to the last, and moves each device when it calls', async () => {
    const { all, ipad, owner, sitter } = await household()
    accepted()
    for (const device of all) {
      expect(await open(device)).toBe(200)
      expect(await keyOf(device)).toBe('old')
    }
    moving()
    expect(await open(ipad)).toBe(200)
    expect([await keyOf(ipad), await keyOf(owner)]).toEqual(['new', 'old'])
    for (const device of all) {
      for (let time = 0; time < 2; time++) expect(await open(device)).toBe(200)
      expect(await keyOf(device)).toBe('new')
    }
    done()
    for (const device of all) expect(await open(device)).toBe(200)
    // What ends somebody's access ends it on any key.
    await db.sql("update members set access_expires_at = now() - interval '1 second' where id = $1", [sitter.memberId])
    await db.sql('update devices set revoked_at = now() where id = $1', [owner.deviceId])
    expect([await open(sitter), await open(owner)]).toEqual([401, 401])
    expect(await open({ ...ipad, secret: randomSecret() })).toBe(401)
    expect(errors).not.toHaveBeenCalled()
  })

  it('asks the database as often while devices move', async () => {
    const { ipad } = await household()
    const visits = async () => {
      db.visits.mockClear()
      await open(ipad)
      return db.visits.mock.calls.length
    }
    const usual = await visits()
    moving()
    expect([await visits(), await visits()]).toEqual([usual, usual])
  })

  it('replaces a made key in the same way, with nothing left of the first', async () => {
    deploy(NEW)
    const { all } = await household()
    const third = newKey()
    deploy(NEW, third, '1')
    for (const device of all) expect(await open(device)).toBe(200)
    deploy(third)
    for (const device of all) expect(await open(device)).toBe(200)
    expect(await db.sql("select * from api_rate_limits where key = 'credential-key:first'")).toEqual([])
  })

  it('lets in two requests of one device at the same moment, and moves it once', async () => {
    const { ipad, owner } = await household()
    moving()
    for (const device of [ipad, owner]) {
      expect(await Promise.all(Array.from({ length: 6 }, () => open(device)))).toEqual(Array(6).fill(200))
      expect(await keyOf(device)).toBe('new')
    }
    // And when they come to two deploys that move it opposite ways.
    await Promise.all([moving, accepted, moving, accepted].map(to => { to(); return open(ipad).then(status => expect(status).toBe(200)) }))
    moving()
    expect(await open(ipad)).toBe(200)
  })

  describe('going back', () => {
    it('halfway, and then without the new key, loses nobody', async () => {
      const { all, ipad, owner } = await household()
      accepted()
      await open(ipad)
      moving()
      await Promise.all([open(ipad), open(owner)])
      accepted()
      for (const device of all) {
        expect(await open(device)).toBe(200)
        expect(await keyOf(device)).toBe('old')
      }
      before()
      for (const device of all) expect(await open(device)).toBe(200)
    })

    it('too early to one key is no refusal for who has moved, and is undone by the other key', async () => {
      const { all, ipad, owner } = await household()
      moving()
      await open(ipad)
      before()
      expect([await open(ipad), await open(owner)]).toEqual([503, 200])
      accepted()
      for (const device of all) expect(await open(device)).toBe(200)
    })

    it('from the last step: the old key as the second one', async () => {
      const { ipad, owner } = await household()
      moving()
      await open(ipad)
      done()
      expect([await open(ipad), await open(owner)]).toEqual([200, 503])
      deploy(NEW, OLD)
      expect([await open(ipad), await open(owner)]).toEqual([200, 200])
      expect(await keyOf(owner)).toBe('new')
    })

    it('never moves anybody to a first key that is the wrong one', async () => {
      const { ipad } = await household()
      moving()
      await open(ipad)
      deploy(WRONG, NEW)
      expect(await open(ipad)).toBe(200)
      expect(await keyOf(ipad)).toBe('new')
    })
  })

  describe('a mistake in the settings', () => {
    const damaged = NEW.slice(0, -3)
    it.each([
      ['the key is another one', () => deploy(WRONG)],
      ['the key is missing', () => deploy()],
      ['both keys are wrong', () => deploy(WRONG, newKey())],
      ['both keys are wrong, and the second is in use', () => deploy(WRONG, newKey(), '1')],
      ['the new key came without the old one', () => done()],
      ['the new key is damaged, and the old one gone', () => deploy(damaged)]
    ])('%s: nobody is refused, and all are back once it is put right', async (_what, mistake) => {
      const { all } = await household()
      mistake()
      for (const device of all) expect(await open(device)).toBe(503)
      expect(await ask(nurseries, '/nurseries', { as: all[2] })).toEqual({ status: 503, body: { error: 'Service unavailable' } })
      for (const device of all) for (const said of [device.deviceId, device.secret, OLD, WRONG, NEW]) expect(JSON.stringify(errors.mock.calls)).not.toContain(said)
      before()
      for (const device of all) expect(await open(device)).toBe(200)
    })

    it.each([
      ['the two are swapped', () => deploy(NEW, OLD)],
      ['the two are swapped, with the old one in use', () => deploy(NEW, OLD, '1')],
      ['the new key is damaged', () => deploy(OLD, damaged, '1')],
      ['the new key is damaged at its start', () => deploy(OLD, NEW.slice(1), '1')],
      ['the last step has it damaged, with the old one put back', () => deploy(damaged, OLD)],
      ['the new key was made with openssl', () => deploy(OLD, WRONG, '1')],
      ['the key was deleted beside the old one', () => deploy('', OLD)],
      ['both are the old one', () => deploy(OLD, OLD, '1')]
    ])('%s: everybody is still let in', async (_what, mistake) => {
      const { all } = await household()
      for (const then of [mistake, moving, mistake, moving, done]) {
        // The mistake again once all have moved would be one without their key.
        if (then === mistake && await keyOf(all[0]) === 'new') continue
        then()
        for (const device of all) expect(await open(device)).toBe(200)
      }
    })

    it('still refuses those who have no access, whatever the key', async () => {
      const { home, owner, caregiver, sitter, ipad } = await household()
      await db.sql('update devices set revoked_at = now() where id = $1', [owner.deviceId])
      await db.sql('update members set removed_at = now() where id = $1', [caregiver.memberId])
      await db.sql("update members set access_expires_at = now() - interval '1 second' where id = $1", [sitter.memberId])
      deploy(WRONG)
      for (const device of [owner, caregiver, sitter, { ...owner, deviceId: crypto.randomUUID() }]) expect(await open(device)).toBe(401)
      await db.sql('update households set deleted_at = now() where id = $1', [home.householdId])
      expect(await open(ipad)).toBe(401)
    })

    it('doesn’t refuse a device that was off for months, if nobody else gets in either', async () => {
      const { all, owner, caregiver, sitter } = await household()
      for (const device of all) await unseenFor(device, 90)
      for (const mistake of [() => deploy(WRONG), () => deploy(WRONG, newKey(), '1'), () => deploy(newKey()), () => deploy(damaged)]) {
        mistake()
        for (const device of all) expect(await open(device)).toBe(503)
        // A family that begins meanwhile doesn't make the wrong key a right one.
        const { credential } = (await ask(bootstrap, '/monitor-bootstrap', { body: {} })).body
        expect([await open(credential), await open(owner)]).toEqual([200, 503])
      }
      await db.sql('update devices set revoked_at = now() where id = $1', [owner.deviceId])
      await db.sql('update members set removed_at = now() where id = $1', [caregiver.memberId])
      await db.sql("update members set access_expires_at = now() - interval '1 second' where id = $1", [sitter.memberId])
      for (const device of [owner, caregiver, sitter]) expect(await open(device)).toBe(401)
    })

    it('doesn’t take a key for right because a removed device had it', async () => {
      const { all, ipad, owner } = await household()
      await db.sql('update devices set revoked_at = now() where id = $1', [owner.deviceId])
      moving()
      for (const device of all.filter(device => device !== owner)) expect(await open(device)).toBe(200)
      await unseenFor(ipad, 90)
      before()
      expect([await open(ipad), await open(owner)]).toEqual([503, 401])
    })

    it('learns the first key only from a device that was linked long before', async () => {
      const home = await db.addFamily('Maya')
      const { camera } = home.rooms[0]
      await longLinked(camera)
      deploy(WRONG)
      const { credential } = (await ask(bootstrap, '/monitor-bootstrap', { body: {} })).body
      expect(await open(credential)).toBe(200)
      expect(await firstKeyKnown()).toBeNull()
      before()
      expect(await open(camera)).toBe(200)
      expect(describeKey(OLD).text).toContain(` ${await firstKeyKnown()}.`)
      deploy(WRONG)
      expect(await open(camera)).toBe(503)
    })

    it('learns it from whichever of two such keys the device has', async () => {
      const home = await db.addFamily('Maya')
      await longLinked(home.rooms[0].camera)
      deploy(WRONG, OLD)
      expect(await open(home.rooms[0].camera)).toBe(200)
      expect(describeKey(OLD).text).toContain(` ${await firstKeyKnown()}.`)
      expect(await keyOf(home.rooms[0].camera)).toBe('old')
      before()
      expect(await open(home.rooms[0].camera)).toBe(200)
    })

    it('puts a wrong number right with the steps in the docs', async () => {
      const { ipad } = await household()
      await db.sql("update api_rate_limits set hits = 1 where key = 'credential-key:first'")
      expect(await open(ipad)).toBe(200)
      const [, statement] = /### A wrong number[\s\S]*?```sql\n([\s\S]*?)```/.exec(readFileSync('docs/KEYS.md', 'utf8'))!
      await db.sql(statement)
      expect(await open(ipad)).toBe(200)
      expect(describeKey(OLD).text).toContain(` ${await firstKeyKnown()}.`)
    })

    it('asks a device to try again that another request moved while this one waited', async () => {
      const { ipad } = await household()
      moving()
      const moved = credentialHash(ipad.secret)
      // A deploy that doesn't know the new key answers last.
      before()
      const pool = db.pool
      const client = await pool.connect()
      try {
        await client.query('begin')
        await client.query('update devices set credential_hash = $2 where id = $1', [ipad.deviceId, moved])
        const answer = open(ipad)
        await vi.waitFor(async () => expect(await db.sql(
          "select 1 from pg_stat_activity where wait_event_type = 'Lock' and query like '%with touched as%' and pid <> pg_backend_pid()")).not.toEqual([]))
        await client.query('commit')
        expect(await answer).toBe(503)
      } finally {
        client.release()
      }
      moving()
      expect(await open(ipad)).toBe(200)
    })

    it('moves nobody to a second key that the script didn’t make', async () => {
      const { all, owner } = await household()
      for (const use of ['', '1']) {
        deploy(OLD, WRONG, use)
        for (const device of all) expect(await open(device)).toBe(200)
        expect(await keyOf(owner)).toBe('old')
      }
      moving()
      await open(all[0])
      // The old one as the second: who still has it gets in, and is moved on, and nobody back.
      for (const use of ['', '1']) {
        deploy(NEW, OLD, use)
        for (const device of all) {
          expect(await open(device)).toBe(200)
          expect(await keyOf(device)).toBe('new')
        }
      }
      before()
      expect(await open(owner)).toBe(503)
    })

    it('is still known after the daily clearing', async () => {
      const { ipad } = await household()
      await runScheduled(new Date('2027-01-05T09:00:00Z'))
      deploy(WRONG)
      expect(await open(ipad)).toBe(503)
    })

    it('isn’t taken for one before any device has proven the key', async () => {
      const home = await db.addFamily('Maya')
      deploy(WRONG)
      expect(await open(home.rooms[0].camera)).toBe(401)
    })
  })

  it('tells a device that was off for months to be linked again, once its key is gone', async () => {
    const { ipad, owner, caregiver } = await household()
    moving()
    await open(ipad)
    await unseenFor(owner, 29)
    await unseenFor(caregiver, 31)
    done()
    expect([await open(owner), await open(caregiver)]).toEqual([503, 401])
    // Removed is removed, however long ago it was here.
    await db.sql('update devices set revoked_at = now() where id = $1', [owner.deviceId])
    expect(await open(owner)).toBe(401)
    await db.sql('update devices set revoked_at = null where id = $1', [owner.deviceId])
    moving()
    expect([await open(owner), await open(caregiver)]).toEqual([200, 200])
  })

  describe('what was under way', () => {
    const poll = (requestId: string, deviceSecret: string) =>
      ask(pairingRequests, `/pairing-requests/${requestId}`, { headers: { 'x-pairing-device-secret': deviceSecret } })

    it('lets in who was invited before, by link or code, and who already asked', async () => {
      const { owner, ipad } = await household()
      const invite = async () => (await ask(familyInvites, '/family-invites', { as: owner, body: { kind: 'member', role: 'caregiver' } })).body
      const [byLink, byCode, asked] = [await invite(), await invite(), await invite()]
      const atRoom = (await ask(pairingInvites, '/pairing-invites', { as: ipad, body: {} })).body
      const join = async (body: object) => {
        const deviceSecret = randomSecret()
        const answer = await ask(redeem, '/pairing-invites/redeem', { body: { ...body, deviceSecret, deviceName: 'Nana' } })
        expect(answer.status).toBe(202)
        return { deviceSecret, ...answer.body as { requestId: string; fingerprint: string } }
      }
      const tokenOf = (link: string) => /#i=([^&]+)/.exec(link)![1]
      const early = await join({ invite: tokenOf(asked.link) })
      moving()
      const joining = [early, await join({ invite: tokenOf(byLink.link) }), await join({ code: byCode.code }), await join({ invite: atRoom.invite })]
      // Its answer was lost on the way, and a deploy came between.
      accepted()
      const again = await ask(redeem, '/pairing-invites/redeem', { body: { invite: tokenOf(byLink.link), deviceSecret: joining[1].deviceSecret, deviceName: 'Nana' } })
      expect(again.body.requestId).toBe(joining[1].requestId)
      moving()
      for (const { requestId, deviceSecret, fingerprint } of joining) {
        expect((await poll(requestId, deviceSecret)).body).toEqual({ status: 'pending' })
        const answer = await ask(pairingRequests, `/pairing-requests/${requestId}`, { as: ipad, body: { action: 'approve', code: fingerprint } })
        expect(answer.body.status).toBe('approved')
        const { credential } = (await poll(requestId, deviceSecret)).body
        expect(await open(credential)).toBe(200)
        expect(await keyOf(credential)).toBe('new')
      }
    })

    it('has a new free family wait for a place all the same, with a code from before', async () => {
      const code = async () => {
        const { rooms: [{ camera }] } = await db.addFamily('Attic')
        return (await ask(pairingInvites, '/pairing-invites', { as: camera, body: {} })).body.invite as string
      }
      vi.stubEnv('LIVEKIT_HOUSEHOLDS', crypto.randomUUID())
      const join = (invite: string) => ask(redeem, '/pairing-invites/redeem', { body: { invite, deviceSecret: randomSecret(), deviceName: 'Phone' } })
      // Shown with the old key, and, going back, with the new one.
      for (const [shown, used] of [[before, before], [before, accepted], [before, moving], [moving, accepted], [moving, done], [before, () => deploy(NEW, OLD)]]) {
        shown()
        const invite = await code()
        used()
        vi.stubEnv('HOME_FAMILIES_LIMIT', '0')
        expect(await join(invite)).toEqual({ status: 403, body: { error: NO_PLACE } })
        vi.stubEnv('HOME_FAMILIES_LIMIT', '1')
        // It wasn't spent.
        expect((await join(invite)).status).toBe(202)
      }
    })

    it('adds an iPad whose code was shown before', async () => {
      const { owner } = await household()
      const ipad = (await ask(bootstrap, '/monitor-bootstrap', { body: {} })).body.credential
      const { claim } = (await ask(nurseryClaims, '/nursery-claims', { as: ipad, body: {} })).body
      moving()
      const use = () => ask(nurseryClaims, '/nursery-claims/redeem', { as: owner, body: { claim, displayName: 'Attic' } })
      const { requestId } = (await use()).body
      // The answer was lost: the same phone asks again.
      expect((await use()).body.requestId).toBe(requestId)
      for (const as of [ipad, owner]) expect((await ask(nurseryClaims, `/nursery-claims/${requestId}`, { as, body: { action: 'approve' } })).status).toBe(200)
      expect(await open(ipad)).toBe(200)
      expect(await keyOf(ipad)).toBe('new')
    })

    it('ends a sign-in begun before with "sign in again", and the next one works', async () => {
      const home = await household()
      const [{ id: account }] = await db.sql('insert into accounts default values returning id')
      await db.sql("insert into account_identities (account_id, provider, subject) values ($1, 'google', 'somebody')", [account])
      await db.sql('update members set account_id = $1 where id = $2', [account, home.owner.memberId])
      const comeBack = async (state: string) => {
        const answer = await signInCallback(new Request(`https://riselight.test/sign-in/callback/google?state=${state}&code=x`), { ip: '10.0.0.1' } as never)
        return answer.headers.get('location')!.split('#')[1]
      }
      const late = await begin(randomSecret())
      moving()
      expect(await comeBack(late)).toBe('e=expired')
      const phone = await signIn('somebody')
      done()
      expect(await open(phone)).toBe(200)
    })

    it('answers a phone from the database again until its family’s mark has settled', async () => {
      const { home, owner } = await household()
      const marks = fakeMarks()
      useMarksForTests(marks)
      const { pass } = (await ask(nurseries, '/nurseries', { as: owner })).body
      const look = async (text: string) => {
        db.visits.mockClear()
        const answer = await ask(nurseries, '/nurseries', { as: owner, headers: { 'x-riselight-pass': text } })
        expect(answer.status).toBe(200)
        return { pass: answer.body.pass as string, visits: db.visits.mock.calls.length }
      }
      expect((await look(pass)).visits).toBe(0)
      moving()
      const first = await look(pass)
      expect(first.visits).toBeGreaterThan(0)
      expect((await look(first.pass)).visits).toBe(0)
      // A change is marked under the new name, and ends the new pass.
      await familyChanges(home.householdId)
      expect((await look(first.pass)).visits).toBeGreaterThan(0)
    })

    it('leaves long enough between two deploys, in the docs, for what was told before them to end', () => {
      const [, minutes] = /Leave \*\*(\d+) minutes\*\* between two/.exec(readFileSync('docs/KEYS.md', 'utf8'))!
      expect(Number(minutes) * 60_000).toBeGreaterThan(PASS_LIFETIME_MS + SETTLED_AFTER_MS)
      expect(readFileSync('docs/KEYS.md', 'utf8')).toContain(`without waiting longer than the ${minutes} minutes`)
    })

    it('keeps alerts going: what phones chose, where they are reached, and what the iPad is asked for', async () => {
      const { home, all, ipad, owner } = await household()
      vi.stubEnv('NOTICE_HOUSEHOLDS', home.householdId)
      vi.stubEnv('APPLE_PUSH_KEY_ID', 'KEY')
      vi.stubEnv('APPLE_PUSH_KEY', generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ format: 'pem', type: 'pkcs8' }) as string)
      const choose = (body: object) => ask(noticeSettings, '/notice-settings', { as: owner, body })
      expect((await choose({ kind: 'apple', address: 'ab'.repeat(32) })).status).toBe(200)
      expect((await choose({ nurseryId: home.rooms[0].id, choice: 'sound' })).status).toBe(200)
      const still = async () => {
        expect((await ask(noticeSettings, '/notice-settings', { as: owner })).body).toMatchObject({
          reachable: true, rooms: [{ id: home.rooms[0].id, choice: 'sound' }, { id: home.rooms[1].id, choice: 'off' }]
        })
        expect((await ask(roomNotice, '/room-notice', { as: ipad })).body).toMatchObject({ notices: 'sound' })
      }
      for (const step of [accepted, moving, accepted, moving]) {
        step()
        await still()
      }
      for (const device of all) await open(device)
      done()
      await still()
      // A wrong key: nobody is told "Off", which would end the alerts.
      deploy(WRONG)
      for (const [handler, path, as] of [[noticeSettings, '/notice-settings', owner], [roomNotice, '/room-notice', ipad]] as const) expect((await ask(handler, path, { as })).status).toBe(503)
      done()
      await still()
    })
  })

  describe('how far it is', () => {
    const daily = async () => {
      logs.mockClear()
      await runScheduled(new Date('2027-01-05T09:00:00Z'))
      // Another line says who may use LiveKit (liveKitAccess.ts).
      return logs.mock.calls.flat().filter(line => line.startsWith('Credential keys'))
    }

    it('says nothing, and asks nothing more, with one key', async () => {
      await household()
      db.visits.mockClear()
      expect(await daily()).toEqual([])
      const usual = db.visits.mock.calls.length
      accepted()
      db.visits.mockClear()
      await daily()
      expect(db.visits.mock.calls.length).toBe(usual + 1)
      expect(errors).not.toHaveBeenCalled()
    })

    it('counts devices and open invitations, names the keys, and names nobody', async () => {
      const { all, ipad, owner, caregiver, sitter } = await household()
      await ask(familyInvites, '/family-invites', { as: owner, body: { kind: 'member', role: 'caregiver' } })
      moving()
      await Promise.all([ipad, owner].map(open))
      await unseenFor(caregiver, 40)
      const inUse = `In use (mark ${MARK}, in CREDENTIAL_PEPPER_NEXT)`
      const other = 'Other (the first key, in CREDENTIAL_PEPPER)'
      expect(await daily()).toEqual([`Credential keys. ${inUse}: 2 devices (0 not seen for 30 days), 0 open invitations and requests. ` +
        `${other}: 3 devices (1 not seen for 30 days), 1 open invitations and requests. On neither: 0 devices. Keep both keys.`])
      for (const device of all) await open(device)
      expect(await daily()).toEqual([expect.stringMatching(/: 5 devices .* 0 devices .* 1 open invitations and requests\. On neither: 0 devices\. Keep both keys\.$/)])
      await db.sql('update pairing_invites set expires_at = now()')
      // Whoever can't come in any more isn't waited for.
      await db.sql("update devices set credential_hash = repeat('0', 64), revoked_at = now() where id = $1", [sitter.deviceId])
      const goAhead = 'Nothing needs the other key any more (the first key, in CREDENTIAL_PEPPER).'
      expect((await daily())[0]).toContain(goAhead)
      deploy(newKey(), OLD)
      expect((await daily())[0]).toMatch(/On neither: 4 devices\..* A key is missing for 4 devices\. Keep both keys\.$/)
    })

    it.each([
      ['the first step', () => accepted()],
      ['a switch that is misspelled', () => deploy(OLD, NEW, 'true')],
      ['a second key that the script didn’t make', () => deploy(OLD, WRONG, '1')],
      ['a made key that replaces a made one, before it is in use', () => deploy(NEW, newKey())]
    ])('gives no go-ahead at %s, though nobody is on the other key', async (_what, settings) => {
      const { all } = await household()
      if (_what.startsWith('a made key')) {
        moving()
        for (const device of all) await open(device)
      }
      settings()
      const [line] = await daily()
      expect(line).toMatch(/: 5 devices .*: 0 devices .*On neither: 0 devices\./)
      expect(line).toMatch(/CREDENTIAL_PEPPER_NEXT is accepted but not in use\. Keep both keys\.$/)
      expect(line).not.toContain('Nothing needs')
    })

    it.each([
      ['a damaged key', () => deploy(NEW.slice(0, -3), OLD)],
      ['a blank key', () => deploy(' ', OLD)],
      ['a damaged key beside a made one', () => deploy(NEW.slice(0, -3), NEW)]
    ])('gives no go-ahead for %s, whatever the one in use is', async (_what, settings) => {
      const { all } = await household()
      if (_what.endsWith('made one')) {
        moving()
        for (const device of all) await open(device)
      }
      settings()
      const [line] = await daily()
      expect(line).toMatch(/^Credential keys\. In use \([^)]*, in CREDENTIAL_PEPPER_NEXT\): 5 devices .*: 0 devices .*On neither: 0 devices\./)
      expect(line).toContain('CREDENTIAL_PEPPER is damaged.')
      expect(line).toMatch(/\. Keep both keys\.$/)
    })

    it('gives no go-ahead for a damaged key that the database knows as the first', async () => {
      const { all } = await household()
      moving()
      for (const device of all) await open(device)
      const secret = NEW.slice(0, -3)
      await db.sql("update api_rate_limits set hits = $1 where key = 'credential-key:first'", [numberOf({ secret, mark: null, setting: 'CREDENTIAL_PEPPER' })])
      deploy(secret, NEW)
      expect((await daily())[0]).toMatch(/Other \(the first key, in CREDENTIAL_PEPPER\): 0 devices .* Keep both keys\.$/)
    })

    it('gives no go-ahead while the old key isn’t the one the database knows, as it can’t count what is on it', async () => {
      const { all, owner } = await household()
      await ask(familyInvites, '/family-invites', { as: owner, body: { kind: 'member', role: 'caregiver' } })
      moving()
      for (const device of all) await open(device)
      for (const change of ["update api_rate_limits set hits = 1 where key = 'credential-key:first'", "delete from api_rate_limits where key = 'credential-key:first'"]) {
        await db.sql(change)
        for (const expiry of ["now() + interval '1 day'", 'now()']) {
          await db.sql(`update pairing_invites set expires_at = ${expiry}`)
          expect((await daily())[0]).toMatch(/: 5 devices .*On neither: 0 devices\. Keep both keys\.$/)
        }
      }
    })

    it('says every day that the switch is wrong, or has no second key', async () => {
      await household()
      deploy(OLD, NEW, 'true')
      for (let day = 0; day < 2; day++) expect((await daily())[0]).toContain('CREDENTIAL_PEPPER_USE_NEXT is not 1, so it does nothing.')
      deploy(OLD, '', '1')
      for (let day = 0; day < 2; day++) expect((await daily())[0]).toContain('CREDENTIAL_PEPPER_USE_NEXT is 1, but CREDENTIAL_PEPPER_NEXT has no new key')
    })

    it('counts nobody twice with two keys without a mark, and tells the wrong one', async () => {
      await household()
      deploy(WRONG, OLD)
      const [line] = await daily()
      expect(line).toMatch(/In use \(not a key that any device was linked with, in CREDENTIAL_PEPPER\): 0 devices .*Other \(the first key, in CREDENTIAL_PEPPER_NEXT\): 5 devices .*Keep both keys\.$/)
    })

    it('is what the query in the docs says too', async () => {
      const { ipad, caregiver } = await household()
      moving()
      await open(ipad)
      await unseenFor(caregiver, 40)
      const [, query] = /How far is it[\s\S]*?```sql\n([\s\S]*?)```/.exec(readFileSync('docs/KEYS.md', 'utf8'))!
      const rows = (await db.sql(query)).map(row => ({ key: row.key, devices: row.devices, not_seen_for_30_days: row.not_seen_for_30_days }))
      expect(rows).toEqual([
        { key: 'first key', devices: 4, not_seen_for_30_days: 1 },
        { key: MARK, devices: 1, not_seen_for_30_days: 0 }
      ])
    })
  })

  it('a lost key: devices wait, until the steps in the docs let them go', async () => {
    const { all, home, owner } = await household()
    const [{ id: account }] = await db.sql('insert into accounts default values returning id')
    await db.sql("insert into account_identities (account_id, provider, subject) values ($1, 'google', 'owner')", [account])
    await db.sql('update members set account_id = $1 where id = $2', [account, owner.memberId])
    done()
    for (const device of all) expect(await open(device)).toBe(503)
    const fresh = (await ask(bootstrap, '/monitor-bootstrap', { body: {} })).body.credential
    const [, statement] = /## The key is lost[\s\S]*?```sql\n([\s\S]*?)```/.exec(readFileSync('docs/KEYS.md', 'utf8'))!
    await db.sql(statement.replace('MARK', MARK))
    for (const device of all) expect(await open(device)).toBe(401)
    expect(await open(fresh)).toBe(200)
    // Whoever had connected an account is in the same family again, and puts the iPad back in its room.
    const phone = await signIn('owner')
    expect(phone.householdId).toBe(home.householdId)
    const { claim } = (await ask(nurseryClaims, '/nursery-claims', { as: fresh, body: {} })).body
    const { requestId } = (await ask(nurseryClaims, '/nursery-claims/redeem', { as: phone, body: { claim, replaceNurseryId: home.rooms[0].id } })).body
    for (const as of [fresh, phone]) expect((await ask(nurseryClaims, `/nursery-claims/${requestId}`, { as, body: { action: 'approve' } })).status).toBe(200)
    expect((await ask(mediaToken, '/media-token', { as: fresh, body: {} })).body.nursery).toEqual({ id: home.rooms[0].id, displayName: 'Maya' })
  })

  it('knows a made key from the first', () => {
    moving()
    expect(credentialKeys().map(({ mark }) => mark)).toEqual([MARK, null])
  })
})
