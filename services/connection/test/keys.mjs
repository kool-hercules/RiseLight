// send-keys.mjs with a stand-in for Wrangler and for the network. Everything
// that leaves the script is recorded: requests, other connections, programs it
// starts, output. The private key may be in exactly one of them.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createPrivateKey, createPublicKey } from 'node:crypto'
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, beforeEach, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const root = mkdtempSync(join(tmpdir(), 'riselight-keys-'))
const log = join(root, 'log')
after(() => rmSync(root, { recursive: true, force: true }))
cpSync(fileURLToPath(new URL('../scripts', import.meta.url)), join(root, 'package/scripts'), { recursive: true })
writeFileSync(join(root, 'package/package.json'), '{"type":"module"}')

writeFileSync(join(root, 'record.mjs'), `import { appendFileSync } from 'node:fs'
export const record = entry => appendFileSync(${JSON.stringify(log)}, JSON.stringify(entry) + '\\n')
`)
mkdirSync(join(root, 'package/node_modules/wrangler/bin'), { recursive: true })
writeFileSync(join(root, 'package/node_modules/wrangler/bin/wrangler.js'), `
const { appendFileSync, readFileSync } = require('node:fs')
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ wrangler: process.argv.slice(2), input: readFileSync(0, 'utf8'), env: process.env }) + '\\n')
if (process.argv[3] === 'list') console.log(process.env.TEST_SECRETS ?? '[]')
process.exit(process.argv[3] === process.env.TEST_WRANGLER_FAILS ? 1 : 0)
`)
writeFileSync(join(root, 'package/node_modules/wrangler/package.json'), '{"type":"commonjs"}')
// Loaded before the script: Netlify's API as documented, and a note of anything else that is tried.
writeFileSync(join(root, 'network.mjs'), `
import childProcess from 'node:child_process'
import dns from 'node:dns'
import net from 'node:net'
import { syncBuiltinESMExports } from 'node:module'
import { record } from './record.mjs'
// What goes wrong: what write, remove and read answer, what is stored in place of what was asked, and a scope it misses out.
const wrong = JSON.parse(process.env.TEST_NETLIFY ?? '{}')
const stored = new Map(wrong.exists ? [['CONNECTION_SIGNING_KEY', {}], ['CONNECTION_SERVICE_URL', {}]] : [])
const answer = (kind, body) => {
  if (kind === 'unreachable') throw new Error('Failed with ' + body)
  if (kind === 'cut off') return new Response(body.slice(0, -5))
  if (kind === 'text') return new Response('Bad request: ' + body)
  return new Response(body, { status: kind })
}
globalThis.fetch = async (url, { method, headers, body, redirect }) => {
  record({ request: method + ' ' + url, body: body ?? null, authorization: headers.authorization, redirect })
  if (url.includes('/sites/')) return Response.json({ id: 'site-id', account_id: 'account-id' })
  const name = /env\\/(\\w+)/.exec(url)?.[1]
  if (method === 'GET') {
    if (wrong.read && stored.has(name)) return answer(wrong.read, 'x')
    return stored.has(name) ? Response.json(stored.get(name)) : new Response(null, { status: 404 })
  }
  if (method === 'DELETE') {
    if (wrong.remove) return answer(wrong.remove, 'x')
    stored.delete(name)
    return new Response(null, { status: 204 })
  }
  const sent = [JSON.parse(body)].flat()[0]
  if (wrong.spelling) sent.scopes = sent.scopes.map(scope => scope === 'post_processing' ? wrong.spelling : scope)
  sent.scopes = sent.scopes.filter(scope => scope !== wrong.misses)
  if (typeof wrong.write !== 'number') stored.set(sent.key, { ...sent, ...(sent.is_secret && wrong.stores) })
  return wrong.write ? answer(wrong.write, body) : Response.json(sent)
}
net.Socket.prototype.connect = function (...args) { record({ connection: String(args[0]?.host ?? args[0]) }); throw new Error('blocked') }
dns.lookup = (...args) => { record({ connection: args[0] }); throw new Error('blocked') }
for (const name of ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync', 'fork']) {
  const original = childProcess[name]
  childProcess[name] = (...args) => { record({ program: args }); return original(...args) }
}
syncBuiltinESMExports()
`)

const SIGN_IN = 'nfp_test-sign-in'
const signIn = join(root, 'Library/Preferences/netlify')
beforeEach(() => {
  mkdirSync(signIn, { recursive: true })
  writeFileSync(join(signIn, 'config.json'), JSON.stringify({ userId: 'u', users: { u: { auth: { token: SIGN_IN } } } }))
})

const address = 'https://riselight-connection.example.workers.dev'
const send = (args, { netlify, ...env } = {}) => {
  writeFileSync(log, '')
  const { status, stdout, stderr } = spawnSync(process.execPath, ['--import', join(root, 'network.mjs'), join(root, 'package/scripts/send-keys.mjs'), ...args], {
    encoding: 'utf8', env: { PATH: process.env.PATH, HOME: root, ...(netlify && { TEST_NETLIFY: JSON.stringify(netlify) }), ...env }
  })
  const entries = readFileSync(log, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
  const writes = entries.filter(({ request }) => /^(POST|PUT)/.test(request)).map(({ body }) => [JSON.parse(body)].flat()[0])
  return { status, output: stdout + stderr, entries, writes, key: writes.find(({ key }) => key === 'CONNECTION_SIGNING_KEY')?.values[0].value }
}
const carrying = (entries, text) => entries.filter(entry => JSON.stringify(entry).includes(text))

test('the private key leaves in one request, to Netlify, and nowhere else', () => {
  const { status, output, entries, writes, key } = send(['a-site', address])
  assert.equal(status, 0, output)
  assert.deepEqual(writes, [
    { key: 'CONNECTION_SIGNING_KEY', scopes: ['functions'], is_secret: true, values: [{ context: 'production', value: key }] },
    { key: 'CONNECTION_SERVICE_URL', scopes: ['builds', 'functions', 'runtime', 'post_processing'], is_secret: false, values: [{ context: 'production', value: address }] }
  ])
  assert.deepEqual(carrying(entries, key).map(({ request, redirect }) => [request, redirect]),
    [['POST https://api.netlify.com/api/v1/accounts/account-id/env?site_id=site-id', 'error']])
  assert.ok(!output.includes(key))
  assert.ok(!readdirSync(root, { recursive: true, withFileTypes: true }).some(entry =>
    entry.isFile() && join(entry.parentPath, entry.name) !== log && readFileSync(join(entry.parentPath, entry.name), 'utf8').includes(key)))
  // Only Wrangler is started, no connection but the requests above, and the Netlify sign-in goes only to Netlify.
  assert.ok(entries.filter(({ program }) => program).every(({ program }) => program[1][0].endsWith('/wrangler/bin/wrangler.js')))
  assert.deepEqual(entries.filter(({ connection }) => connection), [])
  assert.ok(carrying(entries, SIGN_IN).every(({ request }) => request?.includes(' https://api.netlify.com/')))
  assert.ok(!output.includes(SIGN_IN))
})

test("Cloudflare gets the matching public half first, through this package's Wrangler with usage reports off", () => {
  const { entries, key } = send(['a-site', address], { WRANGLER_SEND_METRICS: 'true' })
  const { wrangler, input, env } = entries.find(entry => entry.wrangler?.[1] === 'put')
  assert.match(wrangler.join(' '), /^secret put CONNECTION_PUBLIC_KEY_\d{14}$/)
  assert.equal(env.WRANGLER_SEND_METRICS, 'false')
  const { x, y } = createPublicKey(createPrivateKey({ key: Buffer.from(key, 'base64url'), format: 'der', type: 'pkcs8' })).export({ format: 'jwk' })
  assert.equal(input, Buffer.concat([Buffer.from([4]), Buffer.from(x, 'base64url'), Buffer.from(y, 'base64url')]).toString('base64url'))
  assert.ok(entries.findIndex(entry => entry.input === input) < entries.findIndex(({ request }) => /^(POST|PUT)/.test(request)))
})

test('changing the keys keeps the earlier one working, and says how to end it', () => {
  const { status, output, entries } = send(['a-site', address], {
    netlify: { exists: true }, TEST_SECRETS: '[{"name":"CONNECTION_PUBLIC_KEY_20260101000000","type":"secret_text"},{"name":"OTHER","type":"secret_text"}]'
  })
  assert.equal(status, 0, output)
  assert.equal(entries.filter(({ request }) => request?.startsWith('PUT')).length, 2)
  assert.ok(!entries.some(({ wrangler }) => wrangler?.[1] === 'delete'))
  assert.match(output, /secret delete CONNECTION_PUBLIC_KEY_20260101000000\n/)
  assert.ok(!output.includes('OTHER'))
})

/** Whatever happens, neither the key nor the Netlify sign-in is ever shown. */
const failing = (netlify, args = []) => {
  const result = send(['a-site', address, ...args], { netlify })
  assert.equal(result.status, 1, result.output)
  assert.ok(result.key && !result.output.includes(result.key.slice(0, 30)), result.output)
  assert.ok(!result.output.includes(SIGN_IN))
  assert.ok(!result.output.includes('CONNECTION_SERVICE_URL on Netlify'))
  return { ...result, removed: result.entries.some(({ request }) => request?.startsWith('DELETE')) }
}

test('warns not to deploy when a stop may have cost the site the key or address it was using', () => {
  const warning = /Run this script again BEFORE any deploy/
  for (const netlify of [{ write: 422 }, { write: 'unreachable' }, { stores: { scopes: ['builds'] } }]) {
    assert.match(failing({ ...netlify, exists: true }).output, warning)
    assert.doesNotMatch(failing(netlify).output, warning)
  }
})

test('accepts either way Netlify spells its scopes', () => {
  const { status, output } = send(['a-site', address], { netlify: { spelling: 'post-processing' } })
  assert.equal(status, 0, output)
})

test('removes a value again if Netlify stored it for less than was asked', () => {
  const stopped = (name, misses, args) => {
    const { output, entries } = failing({ misses }, args)
    assert.deepEqual(entries.filter(({ request }) => request?.startsWith('DELETE')).map(({ request }) => /env\/(\w+)/.exec(request)[1]), [name])
    assert.match(output, new RegExp(`${name}: .*everywhere it is needed.*is not stored on Netlify`))
  }
  for (const scope of ['builds', 'runtime', 'post_processing']) stopped('CONNECTION_SERVICE_URL', scope)
  for (const scope of ['builds', 'functions', 'runtime']) stopped('CONNECTION_SIGNING_KEY', scope, ['--also-builds'])
})

test('stops if Netlify will not keep the key out of builds, unless told that is fine', () => {
  const refused = failing({ write: 422 })
  assert.match(refused.output, /--also-builds.*not stored/s)
  assert.ok(!refused.removed)
  const wider = failing({ stores: { scopes: ['builds', 'functions', 'runtime'] } })
  assert.match(wider.output, /--also-builds.*not stored/s)
  assert.ok(wider.removed)
  const { status, writes } = send(['a-site', address, '--also-builds'])
  assert.equal(status, 0)
  assert.deepEqual(writes[0].scopes, ['builds', 'functions', 'runtime'])
})

test('removes the key again if it is not stored as a secret, for production only', () => {
  for (const stores of [{ is_secret: false }, { values: [{ context: 'all' }] }, { values: [{ context: 'production' }, { context: 'deploy-preview' }] }, { values: [] }, { scopes: null }]) {
    const { output, removed } = failing({ stores })
    assert.ok(removed)
    assert.match(output, /is not stored on Netlify/)
  }
})

test('never shows a reply that is cut off, is not JSON or is an error', () => {
  // The value got there all the same, and looking it up shows that.
  for (const write of ['cut off', 'text']) assert.equal(send(['a-site', address], { netlify: { write } }).status, 0)
  for (const write of ['cut off', 'text', 'unreachable', 500]) {
    const { output, key } = send(['a-site', address], { netlify: { write } })
    assert.ok(!output.includes(key.slice(0, 30)), write)
  }
})

test('says the key may still be stored unless Netlify confirms that it is gone', () => {
  const wider = { scopes: ['builds'] }
  for (const netlify of [{ write: 'unreachable' }, { stores: wider, remove: 500 }, { stores: wider, remove: 'unreachable' }, { read: 500 }, { read: 'unreachable' }]) {
    // With `read`, only the look-ups after the key was stored fail; removing it still works.
    const { output } = failing(netlify)
    if (netlify.read) assert.match(output, /is not stored on Netlify/)
    else assert.match(output, /MAY STILL BE STORED[^]*netlify env:unset CONNECTION_SIGNING_KEY --site a-site/)
  }
})

test('sends nothing to Netlify if Cloudflare fails, or with wrong arguments or no readable sign-in', () => {
  const sentNothing = ({ status, entries }) => {
    assert.equal(status, 1)
    assert.ok(!entries.some(({ request }) => /^(POST|PUT|DELETE)/.test(request)))
  }
  for (const step of ['list', 'put']) sentNothing(send(['a-site', address], { TEST_WRANGLER_FAILS: step }))
  sentNothing(send(['a-site', address], { TEST_SECRETS: 'not JSON' }))
  for (const args of [['a-site'], ['a-site', 'http://example.com'], ['a-site', `${address}/`], ['../x', address], ['a-site', address, 'more'], ['--check'], ['--check', 'a-site', address]]) {
    const { status, entries } = send(args)
    assert.equal(status, 1)
    assert.deepEqual(entries, [])
  }
  // Damaged, or moved to the keychain.
  for (const content of [`{"userId":"u","users":{"u":{"auth":{"token":"${SIGN_IN}"`, `${SIGN_IN}`, '{"userId":"u","users":{"u":{"auth":{}}}}', '{}']) {
    writeFileSync(join(signIn, 'config.json'), content)
    const result = send(['a-site', address])
    sentNothing(result)
    assert.match(result.output, /NETLIFY_USE_LEGACY_AUTH_STORAGE=1 netlify login/)
    assert.ok(!result.output.includes(SIGN_IN) && !result.output.includes('SyntaxError'))
  }
  rmSync(signIn, { recursive: true })
  sentNothing(send(['a-site', address]))
})

test('--check looks and changes nothing', () => {
  const { status, output, entries } = send(['--check', 'a-site'])
  assert.equal(status, 0)
  assert.match(output, /knows a-site/)
  assert.deepEqual(entries.map(({ request }) => request), ['GET https://api.netlify.com/api/v1/sites/a-site.netlify.app'])
})
