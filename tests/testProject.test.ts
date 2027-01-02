import { describe, expect, it, vi } from 'vitest'
import { findTestProject, sendSettings, settingsToSend, type Api } from '../scripts/lib/test-project.mjs'
import { reachesElsewhere } from '../scripts/lib/test-site-check.mjs'

// Netlify as its API describes it: one project and its settings.
type Variable = { key: string; is_secret?: boolean; values?: { context: string; value: string }[] }
const NAME = 'riselight-test-x1'
const all = (key: string, value: string): Variable => ({ key, values: [{ context: 'all', value }] })
const netlify = (site: object = {}, variables: Variable[] = [], fails: (method: string, path: string) => number | undefined = () => undefined) => {
  const stored = new Map(variables.map(variable => [variable.key, variable]))
  const changes: string[] = []
  const api: Api = async (method, path, body) => {
    const key = /\/env\/(\w+)\?/.exec(path)?.[1]
    if (method !== 'GET') changes.push(`${method} ${key ?? (body as Variable[])[0].key}`)
    const status = fails(method, path)
    if (status !== undefined) return { status, content: null }
    if (path.startsWith('/sites/')) return path === `/sites/${NAME}.netlify.app` ? { status: 200, content: { id: 'site', account_id: 'account', name: NAME, ...site } } : { status: 404, content: null }
    expect(path).toMatch(/^\/accounts\/account\/env(\/\w+)?\?site_id=site$/)
    if (method === 'POST') for (const item of body as Variable[]) stored.set(item.key, item)
    if (method === 'PUT') stored.set(key!, body as Variable)
    if (method === 'DELETE') stored.delete(key!)
    return { status: 200, content: method === 'GET' ? [...stored.values()] : null }
  }
  return { api, changes, now: () => Object.fromEntries([...stored].map(([key, { values }]) => [key, values?.[0].value])) }
}
const SETTINGS = { DATABASE_URL: 'postgresql://a:secret-word@host/riselight_test', CREDENTIAL_PEPPER: 'test-pepper', LIVEKIT_HOUSEHOLDS: 'nobody' }

describe('sending settings to the test project', () => {
  it('sends the file’s, replaces older ones, takes away what is no longer there, and shows none', async () => {
    const { api, now } = netlify({}, [all('CREDENTIAL_PEPPER', 'test-older'), all('CREDENTIAL_PEPPER_NEXT', 'test-next'), all('CREDENTIAL_PEPPER_USE_NEXT', '1')])
    const say = vi.fn()
    await sendSettings(api, NAME, SETTINGS, say)
    expect(now()).toEqual(SETTINGS)
    expect(say).toHaveBeenCalledOnce()
    for (const value of Object.values(SETTINGS)) expect(say.mock.calls[0][0]).not.toContain(value)
  })

  it.each([
    ['a name that isn’t the test project’s', {}, [], 'riselight'],
    ['a live site’s name with the word in it', {}, [], 'riselight-testers'],
    ['no name, as with a forgotten --site', {}, [], undefined],
    ['a project that isn’t there', {}, [], 'riselight-test-other'],
    ['another project than asked for', { name: 'riselight' }, [], NAME],
    ['a project with a repository', { build_settings: { repo_url: 'https://github.com/someone/something' } }, [], NAME],
    ['live keys', {}, [all('CREDENTIAL_PEPPER', 'q83vEjRWeJ')], NAME],
    ['live keys for one context', {}, [{ key: 'DATABASE_URL', values: [{ context: 'dev', value: SETTINGS.DATABASE_URL }, { context: 'production', value: 'postgresql://a:b@host/neondb' }] }], NAME],
    ['keys that can’t be read', {}, [{ key: 'CREDENTIAL_PEPPER', is_secret: true, values: [] }], NAME],
    ['settings that no test copy has', {}, [all('RISELIGHT_SITE', 'live')], NAME],
    ['Apple’s keys', {}, [all('APPLE_PRIVATE_KEY', 'x')], NAME]
  ] as [string, object, Variable[], string | undefined][])('refuses %s, and changes nothing', async (_, site, variables, name) => {
    const { api, changes } = netlify(site, variables)
    const error = await sendSettings(api, name, SETTINGS).catch((error: Error) => error)
    expect(error).toMatchObject({ message: expect.stringContaining('Nothing was sent') })
    for (const secret of ['secret-word', 'q83vEjRWeJ', 'neondb']) expect((error as Error).message).not.toContain(secret)
    expect(changes).toEqual([])
    await expect(findTestProject(api, name, SETTINGS)).rejects.toThrow()
  })

  it('changes nothing when Netlify can’t say what is there', async () => {
    for (const part of ['/sites/', '/env']) {
      const { api, changes } = netlify({}, [], (_, path) => path.includes(part) ? 0 : undefined)
      await expect(sendSettings(api, NAME, SETTINGS)).rejects.toThrow('Nothing was sent')
      expect(changes).toEqual([])
    }
  })

  it('says which setting didn’t arrive', async () => {
    for (const status of [422, 500, 0]) {
      await expect(sendSettings(netlify({}, [all('CREDENTIAL_PEPPER', 'test-older')], method => method === 'PUT' ? status : undefined).api, NAME, SETTINGS, () => undefined)).rejects.toThrow('CREDENTIAL_PEPPER. Run this again')
      await expect(sendSettings(netlify({}, [all('TALK_HOUSEHOLDS', 'x')], method => method === 'DELETE' ? status : undefined).api, NAME, SETTINGS, () => undefined)).rejects.toThrow('TALK_HOUSEHOLDS')
    }
  })

  it('takes only test values from the file, and keeps back what isn’t for the site', () => {
    expect(settingsToSend({ ...SETTINGS, CONNECTION_PUBLIC_KEY: 'x', TEST_DEVICES_KEY: 'test-x', CONNECTION_SERVICE_URL: '' })).toEqual(SETTINGS)
    expect(() => settingsToSend({ ...SETTINGS, CREDENTIAL_PEPPER: 'q83vEjRWeJ' })).toThrow(/^These are not test values: CREDENTIAL_PEPPER\. Nothing/)
  })
})

describe('what a built page names', () => {
  const ADDRESS = 'https://test--riselight-test-x1.netlify.app'
  const LIVE = 'https://some-live-site.netlify.app'
  const page = (base: string) => `<script>window.__NUXT__={};window.__NUXT__.config={public:{monitorApiBase:"${base}"},app:{buildId:"x"}}</script>`
  const policy = (...more: string[]) => `default-src 'self'; connect-src 'self' https://*.livekit.cloud wss://*.livekit.cloud wss://no-livekit.invalid ${more.join(' ')}; font-src 'self'`

  it('is only the test copy', () => {
    expect(reachesElsewhere(page(''), policy('wss://riselight-connection-test.someone.workers.dev'), ADDRESS, LIVE)).toEqual([])
    expect(reachesElsewhere(page(ADDRESS), policy(), ADDRESS)).toEqual([])
  })
  it('is the live site, known or not', () => {
    for (const live of [LIVE, null]) {
      expect(reachesElsewhere(page(LIVE), policy(), ADDRESS, live)).toEqual(['some-live-site.netlify.app'])
      expect(reachesElsewhere(page(LIVE.replace(/\//g, '\\u002F')), policy(), ADDRESS, live)).toEqual(['some-live-site.netlify.app'])
      expect(reachesElsewhere(page(''), policy(LIVE), ADDRESS, live)).toEqual(['some-live-site.netlify.app'])
    }
    expect(reachesElsewhere(page(''), policy('wss://riselight-connection.someone.workers.dev'), ADDRESS)).toEqual(['riselight-connection.someone.workers.dev'])
    expect(reachesElsewhere(`${page('')}<a href="${LIVE}/">`, policy(), ADDRESS, LIVE)).toEqual(['some-live-site.netlify.app'])
  })
  it('can’t be told from a page without it', () => expect(reachesElsewhere('', policy(), ADDRESS)).toHaveLength(1))
})
