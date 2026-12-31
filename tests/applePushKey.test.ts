import { spawnSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, it, vi } from 'vitest'
import { KEY, KEY_ID, readKeyFile, storePushKey } from '../scripts/lib/apple-push-key.mjs'

// With a key made here and a stand-in for Netlify: nothing is ever sent there.

const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
const pem = privateKey.export({ format: 'pem', type: 'pkcs8' }) as string
const der = privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64')
const file = { id: 'ABCDE12345', key: der }
const yes = async () => true

type Variable = { key: string; scopes: string[]; is_secret: boolean; values: { context: string; value?: string }[] }
const createNetlify = ({ there = [] as string[], post = 201, stores = (variable: Variable): Variable => variable, removes = true, team = {} as Record<string, number> } = {}) => {
  const stored = new Map<string, Variable>(there.map(key => [key, { key, scopes: ['functions'], is_secret: true, values: [{ context: 'production' }] }]))
  const changes: string[] = []
  const ask = async (method: string, path: string, body?: unknown) => {
    if (path === '/sites/our-site.netlify.app') return { status: 200, content: { id: 'site', account_id: 'account' } }
    if (path.startsWith('/sites/')) return { status: 404, content: null }
    const name = /\/env\/(\w+)\?site_id=site$/.exec(path)?.[1]
    const shared = /\/env\/(\w+)$/.exec(path)?.[1]
    if (shared) return { status: team[shared] ?? 404, content: null }
    if (method !== 'GET') changes.push(name ? `${method} ${name}` : method)
    if (method === 'POST') {
      if (post < 300) for (const variable of body as Variable[]) stored.set(variable.key, stores(variable))
      return { status: post, content: null }
    }
    if (method === 'DELETE') return { status: removes && stored.delete(name!) ? 204 : 500, content: null }
    return stored.has(name!) ? { status: 200, content: stored.get(name!) } : { status: 404, content: null }
  }
  return { ask, stored, changes }
}
const failure = async (work: Promise<unknown>): Promise<string> => {
  const message = await work.then(() => 'It worked', (error: Error) => error.message)
  expect(message).not.toContain(der.slice(0, 20))
  return message
}

it('takes the key, and its ID from the name Apple gave the file', () => {
  expect(readKeyFile('AuthKey_ABCDE12345.p8', pem)).toEqual(file)
  expect(readKeyFile('AuthKey_ABCDE12345 (1).p8', pem)).toEqual(file)
})

it('refuses another name or content, and repeats neither', () => {
  for (const name of ['key.p8', 'ApiKey_ABCDE12345.p8', 'SubscriptionKey_ABCDE12345.p8']) expect(() => readKeyFile(name, pem)).toThrow('must keep the name')
  expect(() => readKeyFile('AuthKey_ABCDE12345.p8', 'secret words')).toThrow(/^That file is not a key from Apple\.$/)
  const { privateKey: rsa } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  expect(() => readKeyFile('AuthKey_ABCDE12345.p8', rsa.export({ format: 'pem', type: 'pkcs8' }) as string)).toThrow(/^That file is not a key from Apple\.$/)
})

it('stores both for production and Functions only, the key as a secret', async () => {
  const { ask, stored, changes } = createNetlify()
  await storePushKey(ask, 'our-site', file, yes)
  expect([...stored.values()]).toEqual([
    { key: KEY, scopes: ['functions'], is_secret: true, values: [{ context: 'production', value: der }] },
    { key: KEY_ID, scopes: ['functions'], is_secret: false, values: [{ context: 'production', value: 'ABCDE12345' }] }
  ])
  expect(changes).toEqual(['POST'])
})

it.each([KEY, KEY_ID])('changes nothing if %s already exists', async name => {
  const { ask, changes } = createNetlify({ there: [name] })
  expect(await failure(storePushKey(ask, 'our-site', file, yes))).toBe(`${name} already exists on Netlify. Nothing was changed.`)
  expect(changes).toEqual([])
})

it.each([KEY, KEY_ID])('changes nothing if %s already exists for the whole team', async name => {
  const { ask, changes } = createNetlify({ team: { [name]: 200 } })
  expect(await failure(storePushKey(ask, 'our-site', file, yes))).toBe(`${name} already exists on Netlify, for the whole team. Nothing was changed.`)
  expect(changes).toEqual([])
})

it('asks before it sends anything, with the key’s ID and what Netlify wouldn’t say', async () => {
  const { ask, changes } = createNetlify({ team: { [KEY]: 403 } })
  const confirm = vi.fn(async () => { expect(changes).toEqual([]); return false })
  expect(await failure(storePushKey(ask, 'our-site', file, confirm))).toBe('Nothing was sent.')
  expect(confirm.mock.calls).toEqual([['ABCDE12345', [KEY]]])
  expect(changes).toEqual([])
})

it('changes nothing if Netlify can’t say whether it exists, or doesn’t know the site', async () => {
  const { ask, changes } = createNetlify()
  const down = async (method: string, path: string, body?: unknown) => path.includes('/env/') ? { status: 0, content: null } : ask(method, path, body)
  expect(await failure(storePushKey(down, 'our-site', file, yes))).toContain('Nothing was changed.')
  expect(await failure(storePushKey(ask, 'other', file, yes))).toContain('no Netlify site called other')
  expect(changes).toEqual([])
})

it.each<[string, Parameters<typeof createNetlify>[0]]>([
  ['refuses it', { post: 422 }],
  ['stores it for builds too', { stores: variable => ({ ...variable, scopes: ['builds', 'functions'] }) }],
  ['stores it for deploy previews too', { stores: variable => ({ ...variable, values: [{ context: 'all' }] }) }],
  ['stores it as no secret', { stores: variable => ({ ...variable, is_secret: false }) }]
])('leaves nothing behind when Netlify %s', async (_what, how) => {
  const { ask, stored } = createNetlify(how)
  expect(await failure(storePushKey(ask, 'our-site', file, yes))).toMatch(/It was removed again\..*--also-builds/)
  expect(stored.size).toBe(0)
})

it('says so when it may still be stored', async () => {
  const { ask } = createNetlify({ stores: variable => ({ ...variable, is_secret: false }), removes: false })
  expect(await failure(storePushKey(ask, 'our-site', file, yes))).toContain(`${KEY} and ${KEY_ID} MAY STILL BE STORED.`)
})

it('as a command, says nothing of the key, and stops before Netlify without a sign-in', () => {
  const home = mkdtempSync(join(tmpdir(), 'push-key-'))
  try {
    const path = join(home, 'AuthKey_ABCDE12345.p8')
    writeFileSync(path, pem)
    const run = (...options: string[]) => spawnSync(process.execPath, [join(__dirname, '../scripts/send-apple-push-key.mjs'), ...options], { env: { HOME: home }, encoding: 'utf8' })
    for (const [options, words] of [[['our-site', path], 'No Netlify sign-in'], [['our-site'], 'Usage'], [['our-site', join(home, 'none.p8')], 'can\'t be read']] as const) {
      const { status, stdout, stderr } = run(...options)
      expect(status).toBe(1)
      expect(stderr).toContain(words)
      expect(stdout + stderr).not.toContain(der.slice(0, 20))
    }
  } finally {
    rmSync(home, { recursive: true })
  }
})

it.each([['yes', 'POST'], ['no', null], ['', null]])('as a command, sends only after a typed yes: "%s"', (typed, change) => {
  const home = mkdtempSync(join(tmpdir(), 'push-key-'))
  try {
    const path = join(home, 'AuthKey_ABCDE12345.p8')
    writeFileSync(path, pem)
    mkdirSync(join(home, 'Library/Preferences/netlify'), { recursive: true })
    writeFileSync(join(home, 'Library/Preferences/netlify/config.json'), JSON.stringify({ userId: 'u', users: { u: { auth: { token: 'made-up' } } } }))
    // In place of the network, so that nothing can reach Netlify.
    const stub = join(home, 'stub.mjs')
    writeFileSync(stub, `globalThis.fetch = async (url, { method }) => {
      if (method !== 'GET') console.log('CHANGE ' + method)
      return String(url).includes('/sites/') ? Response.json({ id: 'site', account_id: 'account' }) : new Response(null, { status: 404 })
    }`)
    const { stdout, stderr } = spawnSync(process.execPath, ['--import', pathToFileURL(stub).href, join(__dirname, '../scripts/send-apple-push-key.mjs'), 'our-site', path], { env: { HOME: home }, encoding: 'utf8', input: typed && `${typed}\n` })
    expect(stdout).toContain('The key\'s ID is ABCDE12345.')
    expect(/CHANGE (\w+)/.exec(stdout)?.[1] ?? null).toBe(change)
    if (!change) expect(stderr).toContain('Nothing was sent.')
    expect(stdout + stderr).not.toContain(der.slice(0, 20))
  } finally {
    rmSync(home, { recursive: true })
  }
})
