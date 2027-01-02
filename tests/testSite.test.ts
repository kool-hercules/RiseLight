import { spawn } from 'node:child_process'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import familyInvites from '../netlify/functions/family-invites'
import redeem from '../netlify/functions/pairing-redeem'
import { migrate } from '../scripts/lib/migrations.mjs'
import { newKey } from '../scripts/lib/credential-key.mjs'
import { devicesFor, FAMILIES, inviteFor } from '../scripts/lib/test-families.mjs'
import { openNeon } from './helpers/neonServer'

// Two databases on one server stand in for the live one and the test copy's. The
// functions and the command use their own connections, as they would online. They are
// dropped afterwards, so only on this computer: the real test copy has the same name.
const given = process.env.MONITOR_TEST_DATABASE_URL
// Postgres on a busy CI machine: a test can take longer than the usual 5 seconds.
vi.setConfig({ testTimeout: 20_000 })
const url = given && ['localhost', '127.0.0.1'].includes(new URL(given).hostname) ? given : undefined
const addressOf = (database: string): string => Object.assign(new URL(url!), { pathname: `/${database}` }).href
const LIVE_DATABASE = 'riselight_stand_in_live'

const PEPPER = 'test-pepper-of-the-test-copy-0123456789'
const DEVICES_KEY = 'test-devices-key-0123456789'
const LIVE_PEPPER = 'pepper-of-the-stand-in-live-0123456789'
/** Without a context: as on a computer, where nobody says what this is. */
const deployed = (context: string | null) => ({ ip: '192.0.2.1', waitUntil: () => undefined, ...(context && { deploy: { context, published: context === 'production' } }) }) as never
/** Started anew each time, as a function keeps its connection. */
const roomsOf = async (name: string, context: string | null = 'deploy-preview') => {
  vi.resetModules()
  const { default: nurseries } = await import('../netlify/functions/nurseries')
  const { credential } = devicesFor(DEVICES_KEY)[name]
  const response = await nurseries(new Request('https://riselight.test/nurseries', { headers: { authorization: `Device ${credential.deviceId}.${credential.secret}` } }), deployed(context))
  return { status: response.status, names: (await response.json() as { nurseries?: { displayName: string }[] }).nurseries?.map(({ displayName }) => displayName) }
}

describe.skipIf(!url)('the test copy', () => {
  let neon: Awaited<ReturnType<typeof openNeon>>
  let live: pg.Client
  let test: pg.Client
  const onServer = async (...statements: string[]) => {
    const admin = new pg.Client({ connectionString: url })
    await admin.connect()
    for (const statement of statements) await admin.query(statement)
    await admin.end()
  }
  const dropBoth = () => onServer(...['riselight_test', LIVE_DATABASE].map(name => `drop database if exists ${name} with (force)`))
  const command = (args: string[], env: Record<string, string>) => new Promise<{ status: number | null; said: string }>(done => {
    const child = spawn(process.execPath, ['scripts/test-site.mjs', ...args], { env: { PATH: process.env.PATH, ...env } })
    let said = ''
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { said += chunk })
    child.on('close', status => done({ status, said }))
  })
  const rowsOfLive = async () => (await live.query(`select (select count(*) from households)::int as families, (select count(*) from devices)::int as devices,
    (select count(*) from api_rate_limits)::int as limits, (select max(display_name) from households) as name`)).rows[0]
  const use = (env: Record<string, string>) => { for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value) }
  const errors = vi.spyOn(console, 'error')
  const logged = () => errors.mock.calls.flat().join(' ')

  beforeAll(async () => {
    await dropBoth()
    await onServer('create database riselight_test', `create database ${LIVE_DATABASE}`)
    live = new pg.Client({ connectionString: addressOf(LIVE_DATABASE) })
    await live.connect()
    await migrate(live)
    await live.query("insert into households (display_name) values ('A real family')")
    test = new pg.Client({ connectionString: addressOf('riselight_test') })
    await test.connect()
    neon = await openNeon()
  }, 60_000)
  afterAll(async () => {
    await neon?.close()
    await live?.end()
    await test?.end()
    await dropBoth()
  })
  beforeEach(() => {
    errors.mockReset().mockImplementation(() => undefined)
    neon.asked.length = 0
  })
  afterEach(() => vi.unstubAllEnvs())

  it('is filled by the command, again and again, and keeps a family somebody set up', async () => {
    const env = { DATABASE_URL: addressOf('riselight_test'), CREDENTIAL_PEPPER: PEPPER, TEST_DEVICES_KEY: DEVICES_KEY }
    const first = await command(['fill'], env)
    expect(first).toMatchObject({ status: 0, said: expect.stringContaining('applied 0001') })
    await test.query("insert into households (display_name) values ('Set up by hand')")
    await test.query('update monitors set display_name = $1 where id = $2', ['Changed', '00000000-0000-4000-8000-000000000110'])
    const second = await command(['fill'], env)
    expect(second.status).toBe(0)
    expect(second.said).not.toContain('applied')
    for (const { said } of [first, second]) {
      for (const secret of [PEPPER, url!, ...Object.values(devicesFor(DEVICES_KEY)).map(({ credential }) => credential.secret)]) expect(said).not.toContain(secret)
    }
    const names = (await test.query('select display_name from households order by 1')).rows.map(row => row.display_name)
    expect(names).toEqual(['Set up by hand', ...FAMILIES.map(({ name }) => name)].sort())
    expect((await command(['reset'], env)).status).toBe(0)
    expect((await test.query('select count(*)::int as n from households')).rows[0].n).toBe(FAMILIES.length)
  }, 60_000)

  it('never fills, resets or migrates the live database', async () => {
    const before = await rowsOfLive()
    for (const name of ['fill', 'reset', 'migrate']) {
      for (const pepper of [PEPPER, LIVE_PEPPER]) {
        const { status, said } = await command([name], { DATABASE_URL: addressOf(LIVE_DATABASE), CREDENTIAL_PEPPER: pepper, TEST_DEVICES_KEY: DEVICES_KEY })
        expect(status).toBe(1)
        expect(said).toContain('DATABASE_URL')
        expect(said).not.toContain(LIVE_DATABASE)
      }
    }
    expect(await rowsOfLive()).toEqual(before)
  }, 60_000)

  // Each step of docs/KEYS.md, forth and back, with `fill` and `reset` at any of them.
  it('can be filled at every step of replacing its key, and lets every made-up device in there and in the next', async () => {
    const key = newKey({ forTest: true })
    const steps: [string, string, string][] = [[PEPPER, '', ''], [PEPPER, key, ''], [PEPPER, key, '1'], [key, '', ''], [key, PEPPER, '']]
    const settings = ([CREDENTIAL_PEPPER, CREDENTIAL_PEPPER_NEXT, CREDENTIAL_PEPPER_USE_NEXT]: string[]) =>
      ({ DATABASE_URL: addressOf('riselight_test'), CREDENTIAL_PEPPER, CREDENTIAL_PEPPER_NEXT, CREDENTIAL_PEPPER_USE_NEXT })
    const allIn = async () => {
      for (const [name, { rooms }] of Object.entries(devicesFor(DEVICES_KEY))) expect(await roomsOf(name)).toEqual({ status: 200, names: rooms })
    }
    for (const [at, step] of steps.entries()) {
      const { status, said } = await command([at % 2 ? 'fill' : 'reset'], { ...settings(step), TEST_DEVICES_KEY: DEVICES_KEY })
      expect({ status, said }).toMatchObject({ status: 0 })
      for (const secret of [key, PEPPER]) expect(said).not.toContain(secret)
      const marked = (await test.query("select bool_and(credential_hash like '%:%') as all, bool_or(credential_hash like '%:%') as some from devices")).rows[0]
      expect(marked).toEqual({ all: step[0] === key, some: step[0] === key })
      for (const settled of steps.slice(at, at + 2)) {
        use(settings(settled))
        // From the second step to the last, every device has to have called.
        await allIn()
      }
      // The invitation too, by its code, which is hashed in its own way.
      use(settings(step))
      const answer = await redeem(new Request('https://riselight.test/pairing-invites/redeem', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ deviceName: 'New phone', deviceSecret: 's'.repeat(43), code: inviteFor(DEVICES_KEY).code })
      }), deployed('deploy-preview'))
      expect(answer.status).toBe(202)
    }
    expect((await command(['reset'], { ...settings(steps[0]), TEST_DEVICES_KEY: DEVICES_KEY })).status).toBe(0)
  }, 120_000)

  describe('with its own values', () => {
    beforeEach(() => use({ DATABASE_URL: addressOf('riselight_test'), CREDENTIAL_PEPPER: PEPPER, LIVEKIT_URL: 'wss://no-livekit.invalid', LIVEKIT_API_KEY: 'test-none', LIVEKIT_API_SECRET: 'test-secret' }))

    it('gives each made-up device its rooms', async () => {
      for (const [name, { rooms }] of Object.entries(devicesFor(DEVICES_KEY))) expect(await roomsOf(name)).toEqual({ status: 200, names: rooms })
      expect(new Set(neon.asked)).toEqual(new Set(['riselight_test']))
    }, 30_000)

    it('has an invitation that is open, for its link and its code', async () => {
      const { credential } = devicesFor(DEVICES_KEY).owner
      const response = await familyInvites(new Request('https://riselight.test/family-invites', { headers: { authorization: `Device ${credential.deviceId}.${credential.secret}` } }), deployed('deploy-preview'))
      expect((await response.json() as { invites: unknown[] }).invites).toEqual([expect.objectContaining({ label: 'Grandparent', status: 'active', role: 'caregiver' })])
      const ask = (body: object) => redeem(new Request('https://riselight.test/pairing-invites/redeem', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ deviceName: 'New phone', deviceSecret: 's'.repeat(43), ...body })
      }), deployed('deploy-preview'))
      const { code, token } = inviteFor(DEVICES_KEY)
      expect((await ask({ code: '0'.repeat(10) })).status).not.toBe(202)
      expect((await ask({ invite: token })).status).toBe(202)
      expect((await command(['fill'], { DATABASE_URL: addressOf('riselight_test'), CREDENTIAL_PEPPER: PEPPER, TEST_DEVICES_KEY: DEVICES_KEY })).status).toBe(0)
      expect((await ask({ code })).status).toBe(202)
    }, 30_000)

    it('would run as the live site only until that is set as live', async () => {
      expect((await roomsOf('owner', 'production')).status).toBe(200)
      use({ RISELIGHT_SITE: 'live' })
      neon.asked.length = 0
      expect((await roomsOf('owner', 'production')).status).toBe(503)
      expect(logged()).toContain('CREDENTIAL_PEPPER, DATABASE_URL')
      expect(neon.asked).toEqual([])
    })
  })

  it('never asks the live database, whichever live value slipped in', async () => {
    const before = await rowsOfLive()
    for (const CREDENTIAL_PEPPER of [PEPPER, LIVE_PEPPER]) {
      use({ DATABASE_URL: addressOf(LIVE_DATABASE), CREDENTIAL_PEPPER })
      for (const context of ['deploy-preview', 'branch-deploy', 'dev', null]) expect((await roomsOf('owner', context)).status).toBe(503)
    }
    expect(neon.asked).toEqual([])
    expect(await rowsOfLive()).toEqual(before)
    expect(logged()).toContain('Refusing to run')
    expect(logged()).not.toContain(LIVE_DATABASE)
  })

  it('leaves the live site working on the live database, set as live or not', async () => {
    use({ DATABASE_URL: addressOf(LIVE_DATABASE), CREDENTIAL_PEPPER: LIVE_PEPPER })
    for (const RISELIGHT_SITE of ['', 'live']) {
      use({ RISELIGHT_SITE })
      // It answers by its own database, where the made-up devices are nobody.
      expect((await roomsOf('owner', 'production')).status).toBe(401)
    }
    expect(neon.asked.length).toBeGreaterThan(0)
    expect(new Set(neon.asked)).toEqual(new Set([LIVE_DATABASE]))
  })
})
