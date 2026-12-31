import { spawnSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { KEY, KEY_ID, readKeyFile, storePushKey } from '../scripts/lib/apple-push-key.mjs'

// With a key made here and a stand-in for Netlify: nothing is ever sent there.

const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
const pem = privateKey.export({ format: 'pem', type: 'pkcs8' }) as string
const der = privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64')
const file = { id: 'ABCDE12345', key: der }

type Variable = { key: string; scopes: string[]; is_secret: boolean; values: { context: string; value?: string }[] }
const createNetlify = ({ there = [] as string[], post = 201, stores = (variable: Variable): Variable => variable, removes = true } = {}) => {
  const stored = new Map<string, Variable>(there.map(key => [key, { key, scopes: ['functions'], is_secret: true, values: [{ context: 'production' }] }]))
  const changes: string[] = []
  const ask = async (method: string, path: string, body?: unknown) => {
    if (path === '/sites/our-site.netlify.app') return { status: 200, content: { id: 'site', account_id: 'account' } }
    if (path.startsWith('/sites/')) return { status: 404, content: null }
    const name = /\/env\/(\w+)\?site_id=site$/.exec(path)?.[1]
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
  expect(() => readKeyFile('key.p8', pem)).toThrow('must keep the name')
  expect(() => readKeyFile('AuthKey_ABCDE12345.p8', 'secret words')).toThrow(/^That file is not a key from Apple\.$/)
  const { privateKey: rsa } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  expect(() => readKeyFile('AuthKey_ABCDE12345.p8', rsa.export({ format: 'pem', type: 'pkcs8' }) as string)).toThrow(/^That file is not a key from Apple\.$/)
})

it('stores both for production and Functions only, the key as a secret', async () => {
  const { ask, stored, changes } = createNetlify()
  await storePushKey(ask, 'our-site', file)
  expect([...stored.values()]).toEqual([
    { key: KEY, scopes: ['functions'], is_secret: true, values: [{ context: 'production', value: der }] },
    { key: KEY_ID, scopes: ['functions'], is_secret: false, values: [{ context: 'production', value: 'ABCDE12345' }] }
  ])
  expect(changes).toEqual(['POST'])
})

it.each([KEY, KEY_ID])('changes nothing if %s already exists', async name => {
  const { ask, changes } = createNetlify({ there: [name] })
  expect(await failure(storePushKey(ask, 'our-site', file))).toBe(`${name} already exists on Netlify. Nothing was changed.`)
  expect(changes).toEqual([])
})

it('changes nothing if Netlify can’t say whether it exists, or doesn’t know the site', async () => {
  const { ask, changes } = createNetlify()
  const down = async (method: string, path: string, body?: unknown) => path.includes('/env/') ? { status: 0, content: null } : ask(method, path, body)
  expect(await failure(storePushKey(down, 'our-site', file))).toContain('Nothing was changed.')
  expect(await failure(storePushKey(ask, 'other', file))).toContain('no Netlify site called other')
  expect(changes).toEqual([])
})

it.each<[string, Parameters<typeof createNetlify>[0]]>([
  ['refuses it', { post: 422 }],
  ['stores it for builds too', { stores: variable => ({ ...variable, scopes: ['builds', 'functions'] }) }],
  ['stores it for deploy previews too', { stores: variable => ({ ...variable, values: [{ context: 'all' }] }) }],
  ['stores it as no secret', { stores: variable => ({ ...variable, is_secret: false }) }]
])('leaves nothing behind when Netlify %s', async (_what, how) => {
  const { ask, stored } = createNetlify(how)
  expect(await failure(storePushKey(ask, 'our-site', file))).toMatch(/It was removed again\..*--also-builds/)
  expect(stored.size).toBe(0)
})

it('says so when it may still be stored', async () => {
  const { ask } = createNetlify({ stores: variable => ({ ...variable, is_secret: false }), removes: false })
  expect(await failure(storePushKey(ask, 'our-site', file))).toContain(`${KEY} and ${KEY_ID} MAY STILL BE STORED.`)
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
