import { spawnSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import fc from 'fast-check'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { notTestValues, settingsProblem, siteKind, testValues } from '../scripts/lib/settings-guard.mjs'

// Made up for this test, in the shapes the live ones have.
const LIVE = {
  DATABASE_URL: 'postgresql://someone:pw-live@ep-quiet-sea-123456-pooler.eu-central-1.aws.neon.tech/neondb?sslmode=require&channel_binding=require',
  CREDENTIAL_PEPPER: 'q83vEjRWeJq83vEjRWeJq83vEjRWeJq83vEjRWeJ/+A=',
  LIVEKIT_URL: 'wss://somewhere-abc123.livekit.cloud',
  LIVEKIT_API_KEY: 'APIabcdefgh',
  LIVEKIT_API_SECRET: 'livesecretlivesecretlivesecret',
  CONNECTION_SERVICE_URL: 'https://riselight-connection.someone.workers.dev'
}
const TEST = {
  DATABASE_URL: 'postgresql://someone:pw-test@ep-loud-hill-654321-pooler.eu-central-1.aws.neon.tech/riselight_test?sslmode=require&channel_binding=require',
  CREDENTIAL_PEPPER: 'test-abcdefghijklmnopqrstuvwxyz',
  LIVEKIT_URL: 'wss://no-livekit.invalid',
  LIVEKIT_API_KEY: 'test-none',
  LIVEKIT_API_SECRET: 'test-abcdefghijklmnopqrstuvwxyz',
  CONNECTION_SERVICE_URL: 'https://riselight-connection-test.someone.workers.dev'
}
const made = () => `rlkey_${'0f'.repeat(32)}_12345678`
const names = Object.keys(LIVE) as (keyof typeof LIVE)[]
const HOSTED = { SITE_ID: 'x' }
const CONTEXTS = ['deploy-preview', 'branch-deploy', 'dev', 'preview-server', 'some-branch']

describe('which copy this is', () => {
  it('goes by what Netlify says of the deploy', () => {
    for (const context of CONTEXTS) expect(siteKind({ context, published: false }, { ...HOSTED, RISELIGHT_SITE: 'live' })).toBe('test')
    expect(siteKind({ context: 'production' }, {})).toBe('live')
  })
  it('takes whatever visitors get for the live site, whatever its context is called', () => {
    expect(siteKind({ context: 'branch-deploy', published: true }, HOSTED)).toBe('live')
  })
  it('takes it for the live site when Netlify says nothing, and for a local run on a computer', () => {
    for (const name of ['SITE_ID', 'AWS_LAMBDA_FUNCTION_NAME', 'LAMBDA_TASK_ROOT', 'NETLIFY']) expect(siteKind(null, { [name]: 'x' })).toBe('live')
    expect(siteKind({}, { RISELIGHT_SITE: 'live' })).toBe('live')
    expect(siteKind(null, {})).toBe('test')
    expect(siteKind(null, { ...HOSTED, NETLIFY_DEV: 'true' })).toBe('test')
  })
})

describe('a preview, a branch deploy or a local run', () => {
  it('runs with test values, and with none', () => {
    for (const context of CONTEXTS) {
      expect(settingsProblem({ context }, { ...HOSTED, ...TEST })).toBeNull()
      expect(settingsProblem({ context }, HOSTED)).toBeNull()
    }
    expect(settingsProblem(null, { ...TEST, LIVEKIT_URL: 'ws://127.0.0.1:7880', CONNECTION_SERVICE_URL: 'http://localhost:8787' })).toBeNull()
  })
  it.each(names)('refuses a live %s among test values, by its name only', name => {
    for (const deploy of [...CONTEXTS.map(context => ({ context })), null]) {
      const problem = settingsProblem(deploy, { ...TEST, [name]: LIVE[name] })
      expect(problem).toMatchObject({ refuse: true })
      expect(problem!.text).toContain(`${name}. See`)
      for (const value of [...Object.values(LIVE), ...Object.values(TEST)]) expect(problem!.text).not.toContain(value)
    }
  })
  it('refuses the keys of a change of CREDENTIAL_PEPPER too', () => {
    for (const live of [LIVE.CREDENTIAL_PEPPER, made()]) {
      expect(notTestValues({ ...TEST, CREDENTIAL_PEPPER: live, CREDENTIAL_PEPPER_NEXT: live })).toEqual(['CREDENTIAL_PEPPER', 'CREDENTIAL_PEPPER_NEXT'])
    }
    expect(notTestValues({ ...TEST, CREDENTIAL_PEPPER_NEXT: `test-${made()}`, CREDENTIAL_PEPPER_USE_NEXT: '1' })).toEqual([])
    expect(testValues({ CREDENTIAL_PEPPER_NEXT: `test-${made()}` })).toEqual(['CREDENTIAL_PEPPER_NEXT'])
  })
  it('lets the switch beside them be 1 or unset, and nothing else', () => {
    for (const value of ['1', '', undefined]) expect(notTestValues({ CREDENTIAL_PEPPER_USE_NEXT: value })).toEqual([])
    for (const value of ['0', 'test-1', made()]) expect(notTestValues({ CREDENTIAL_PEPPER_USE_NEXT: value })).toEqual(['CREDENTIAL_PEPPER_USE_NEXT'])
    for (const value of ['0', '1', 'test-1']) expect(testValues({ CREDENTIAL_PEPPER_USE_NEXT: value })).toEqual([])
  })
  it.each([
    'postgresql://a:b@host/neondb?application_name=riselight_test', 'postgresql://a:b@host/neondb#/riselight_test',
    'postgresql://a:riselight_test@host/neondb', 'postgresql://a:b@host/riselight_test?host=other', 'postgresql://a:b@host/riselight_test?database=neondb',
    'postgresql://a:b@host/riselight_test?options=endpoint%3Dother', 'postgresql://a:b@host/riselight_test/neondb', 'postgresql://a:b@host/riselight_test2',
    'postgresql://a:b@host/', 'https://host/riselight_test', 'riselight_test', ' '
  ])('is not fooled by %s', DATABASE_URL => {
    expect(notTestValues({ DATABASE_URL })).toEqual(['DATABASE_URL'])
  })
  it.each(['wss://live.livekit.cloud/?x=.invalid', 'wss://no-livekit.invalid@live.livekit.cloud', 'wss://127.0.0.1.livekit.cloud', 'nonsense'])('nor by %s', LIVEKIT_URL => {
    expect(notTestValues({ LIVEKIT_URL })).toEqual(['LIVEKIT_URL'])
  })
})

describe('the live site', () => {
  const live = { RISELIGHT_SITE: 'live', ...HOSTED }
  it('runs with its own values, set as live or not yet', () => {
    for (const deploy of [{ context: 'production', published: true }, null]) {
      expect(settingsProblem(deploy, { ...HOSTED, ...LIVE })).toBeNull()
      expect(settingsProblem(deploy, { ...live, ...LIVE })).toBeNull()
    }
  })
  it.each(names)('refuses a test value for %s once it is set as live, and only says so before', name => {
    const slipped = { ...LIVE, [name]: TEST[name] }
    expect(settingsProblem({ context: 'production' }, { ...live, ...slipped })).toMatchObject({ refuse: true, text: expect.stringContaining(`${name}. See`) })
    expect(settingsProblem({ context: 'production' }, { ...HOSTED, ...slipped })).toMatchObject({ refuse: false })
  })

  // The promise that matters most: nothing but a test value can stop it.
  const setting = fc.oneof(fc.string(), fc.webUrl(), fc.constantFrom(...Object.values(LIVE)), fc.constant(undefined))
  const anything = fc.record(Object.fromEntries([...names, 'CREDENTIAL_PEPPER_NEXT', 'CREDENTIAL_PEPPER_USE_NEXT', 'RISELIGHT_SITE', 'CONTEXT', 'NETLIFY_DEV', 'URL'].map(name => [name, setting])))
  const liveDeploy = fc.constantFrom({ context: 'production' }, { context: 'production', published: true }, { context: 'odd', published: true }, { context: undefined }, {}, null, undefined)
  it('never refuses anything before RISELIGHT_SITE=live', () => {
    fc.assert(fc.property(anything, liveDeploy, (env, deploy) => {
      if (env.RISELIGHT_SITE === 'live') return
      if (!deploy?.context && env.NETLIFY_DEV === 'true') return
      expect(settingsProblem(deploy, { ...env, ...TEST, ...HOSTED })?.refuse ?? false).toBe(false)
    }))
  })
  it('never refuses what isn’t plainly a test value after it', () => {
    fc.assert(fc.property(anything, liveDeploy, (env, deploy) => {
      const all = { ...env, ...live, NETLIFY_DEV: undefined }
      fc.pre(Object.values(env).every(value => !/test|invalid/i.test(value ?? '')))
      expect(testValues(all)).toEqual([])
      expect(settingsProblem(deploy, all)).toBeNull()
    }))
  })
})

describe('the build on Netlify', () => {
  const build = (env: Record<string, string>) => spawnSync(process.execPath, ['scripts/check-settings.mjs'], { env: { PATH: process.env.PATH, ...env }, encoding: 'utf8' })
  it('stops where the settings belong to another copy, and says which', () => {
    for (const [env, bad] of [
      [{ CONTEXT: 'deploy-preview', ...LIVE }, LIVE], [{ CONTEXT: 'branch-deploy', ...LIVE }, LIVE],
      [{ CONTEXT: 'production', RISELIGHT_SITE: 'live', ...TEST }, TEST]
    ] as const) {
      const { status, stderr, stdout } = build({ NETLIFY: 'true', ...env })
      expect(status).toBe(1)
      for (const name of names) expect(stderr).toContain(name)
      for (const value of Object.values(bad)) expect(stderr + stdout).not.toContain(value)
    }
  })
  it('goes on everywhere else', () => {
    for (const env of [
      { NETLIFY: 'true', CONTEXT: 'production', ...LIVE }, { NETLIFY: 'true', CONTEXT: 'production', RISELIGHT_SITE: 'live', ...LIVE },
      { NETLIFY: 'true', CONTEXT: 'production', ...TEST }, { NETLIFY: 'true', ...LIVE }, { NETLIFY: 'true', CONTEXT: 'deploy-preview', ...TEST }, { ...LIVE }, {}
    ]) expect(build(env).status).toBe(0)
  })
})

describe('every function', () => {
  const functions = readdirSync('netlify/functions').filter(file => file.endsWith('.ts'))
  const logged = vi.spyOn(console, 'error')
  beforeEach(() => {
    logged.mockReset().mockImplementation(() => undefined)
    for (const [name, value] of Object.entries(LIVE)) vi.stubEnv(name, value)
  })
  afterEach(() => vi.unstubAllEnvs())

  it.each(functions.filter(file => file !== 'expire-sitters.ts'))('%s does nothing on a preview with live settings', async file => {
    const reached = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('must not be reached'))
    const { default: handler } = await import(`../netlify/functions/${file.slice(0, -3)}.ts`) as { default: (request: Request, context: unknown) => Promise<Response> }
    for (const method of ['GET', 'POST']) {
      const response = await handler(new Request('https://preview.test/', { method }), { ip: '192.0.2.1', deploy: { context: 'deploy-preview', published: false } })
      // A sign-in always goes back to a page.
      expect(response.status).toBe(file === 'sign-in-callback.ts' ? 303 : 503)
      expect(logged.mock.lastCall!.join(' ')).toContain('Refusing to run')
      for (const value of Object.values(LIVE)) expect(logged.mock.lastCall!.join(' ') + await response.clone().text()).not.toContain(value)
    }
    expect(reached).not.toHaveBeenCalled()
    reached.mockRestore()
  })

  describe('the scheduled one', () => {
    // As Netlify's own runtime makes context.deploy from the headers of a call
    // (@netlify/serverless-functions-api 2.31.1): one that is missing is '' or false.
    const deployOf = (headers: Record<string, string>) => ({
      branch: headers['x-nf-branch'] ?? '', context: headers['x-nf-deploy-context'] ?? '', id: headers['x-nf-deploy-id'] ?? '', published: headers['x-nf-deploy-published'] === '1'
    })
    const run = async (context: unknown) => {
      vi.resetModules()
      const reached = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('not online in a test'))
      try {
        const { default: scheduled } = await import('../netlify/functions/expire-sitters')
        const request = new Request('https://riselight.test/.netlify/functions/expire-sitters', { method: 'POST', body: JSON.stringify({ next_run: '2027-01-02T03:05:00.000Z' }) })
        const failure = await scheduled(request, context as never).then(() => null, (error: Error) => error.message)
        return { failure, asked: reached.mock.calls.length }
      } finally {
        reached.mockRestore()
      }
    }

    it.each([
      ['all it can say', { deploy: deployOf({ 'x-nf-deploy-context': 'production', 'x-nf-deploy-published': '1', 'x-nf-deploy-id': 'a', 'x-nf-branch': 'main' }) }],
      ['no word on whether it is published', { deploy: deployOf({ 'x-nf-deploy-context': 'production' }) }],
      ['only that it is published', { deploy: deployOf({ 'x-nf-deploy-published': '1' }) }],
      ['another name for a published deploy', { deploy: deployOf({ 'x-nf-deploy-published': '1', 'x-nf-deploy-context': 'branch-deploy' }) }],
      ['none of the headers', { deploy: deployOf({}) }], ['no deploy', {}], ['no context', undefined]
    ])('always runs on the live site, when Netlify gives %s', async (_, context) => {
      vi.stubEnv('SITE_ID', 'x')
      for (const site of ['', 'live']) {
        vi.stubEnv('RISELIGHT_SITE', site)
        // Every run, the hourly and the daily one too.
        for (const at of ['2027-01-02T03:05:00Z', '2027-01-02T03:00:00Z', '2027-01-02T00:00:00Z']) {
          vi.useFakeTimers({ now: new Date(at), toFake: ['Date'] })
          const { failure, asked } = await run(context).finally(() => vi.useRealTimers())
          expect(failure).toBeNull()
          expect(asked).toBeGreaterThan(0)
        }
      }
      expect(logged.mock.calls.flat().join(' ')).not.toContain('Refusing')
    }, 60_000)

    it('asks nobody on a preview with live settings, or on the live site with test ones', async () => {
      expect(await run({ deploy: deployOf({ 'x-nf-deploy-context': 'deploy-preview' }) })).toEqual({ failure: expect.stringContaining('Refusing to run'), asked: 0 })
      for (const [name, value] of Object.entries({ ...TEST, RISELIGHT_SITE: 'live' })) vi.stubEnv(name, value)
      expect(await run({ deploy: deployOf({ 'x-nf-deploy-context': 'production', 'x-nf-deploy-published': '1' }) })).toEqual({ failure: expect.stringContaining('Refusing to run'), asked: 0 })
    })
  })
})
