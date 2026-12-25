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
process.exit(Number(process.env.TEST_WRANGLER_EXIT ?? 0))
`)
writeFileSync(join(root, 'package/node_modules/wrangler/package.json'), '{"type":"commonjs"}')
// Loaded before the script: Netlify's API as documented, and a note of anything else that is tried.
writeFileSync(join(root, 'network.mjs'), `
import childProcess from 'node:child_process'
import dns from 'node:dns'
import net from 'node:net'
import { syncBuiltinESMExports } from 'node:module'
import { record } from './record.mjs'
const mode = process.env.TEST_NETLIFY
globalThis.fetch = async (url, { method, headers, body, redirect }) => {
  record({ request: method + ' ' + url, body: body ?? null, authorization: headers.authorization, redirect })
  if (url.includes('/sites/')) return Response.json({ id: 'site-id', account_id: 'account-id' })
  if (method === 'GET') return mode === 'exists' ? Response.json({}) : new Response(null, { status: 404 })
  if (method === 'DELETE') return new Response(null, { status: 204 })
  const sent = JSON.parse(body)
  const { key, scopes } = Array.isArray(sent) ? sent[0] : sent
  if (mode === 'refuses' && key === 'CONNECTION_SIGNING_KEY') return new Response(body, { status: 422 })
  const saved = { key, scopes: mode === 'widens' ? ['builds', 'functions', 'runtime'] : scopes }
  return Response.json(Array.isArray(sent) ? [saved] : saved)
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
const send = (args, env = {}) => {
  writeFileSync(log, '')
  const { status, stdout, stderr } = spawnSync(process.execPath, ['--import', join(root, 'network.mjs'), join(root, 'package/scripts/send-keys.mjs'), ...args], {
    encoding: 'utf8', env: { PATH: process.env.PATH, HOME: root, ...env }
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
  // One program, no connection but the requests above, and the Netlify sign-in goes only to Netlify.
  assert.equal(entries.filter(({ program }) => program).length, 1)
  assert.deepEqual(entries.filter(({ connection }) => connection), [])
  assert.ok(carrying(entries, SIGN_IN).every(({ request }) => request?.includes(' https://api.netlify.com/')))
  assert.ok(!output.includes(SIGN_IN))
})

test("Cloudflare gets the matching public half, through this package's Wrangler with usage reports off", () => {
  const { entries, key } = send(['a-site', address], { WRANGLER_SEND_METRICS: 'true' })
  const { wrangler, input, env } = entries.find(entry => entry.wrangler)
  assert.deepEqual(wrangler, ['secret', 'put', 'CONNECTION_PUBLIC_KEY'])
  assert.equal(env.WRANGLER_SEND_METRICS, 'false')
  const { x, y } = createPublicKey(createPrivateKey({ key: Buffer.from(key, 'base64url'), format: 'der', type: 'pkcs8' })).export({ format: 'jwk' })
  assert.equal(input, Buffer.concat([Buffer.from([4]), Buffer.from(x, 'base64url'), Buffer.from(y, 'base64url')]).toString('base64url'))
})

test('replaces values that are already there', () => {
  const { status, entries } = send(['a-site', address], { TEST_NETLIFY: 'exists' })
  assert.equal(status, 0)
  assert.equal(entries.filter(({ request }) => request?.startsWith('PUT')).length, 2)
})

test('stops if Netlify will not keep the key out of builds, unless told that is fine', () => {
  for (const [mode, removed] of [['refuses', 0], ['widens', 1]]) {
    const { status, output, entries, key } = send(['a-site', address], { TEST_NETLIFY: mode })
    assert.equal(status, 1)
    assert.match(output, /--also-builds/)
    assert.ok(!output.includes(key))
    assert.equal(entries.filter(({ request }) => request?.startsWith('DELETE')).length, removed)
    assert.ok(!entries.some(entry => entry.wrangler))
  }
  const { status, writes } = send(['a-site', address, '--also-builds'])
  assert.equal(status, 0)
  assert.deepEqual(writes[0].scopes, ['builds', 'functions', 'runtime'])
})

test('says so when Cloudflare fails, and does nothing with wrong arguments or no sign-in', () => {
  assert.match(send(['a-site', address], { TEST_WRANGLER_EXIT: '1' }).output, /Cloudflare: failed/)
  for (const args of [['a-site'], ['a-site', 'http://example.com'], ['a-site', `${address}/`], ['../x', address], ['a-site', address, 'more']]) {
    const { status, entries } = send(args)
    assert.equal(status, 1)
    assert.deepEqual(entries, [])
  }
  rmSync(signIn, { recursive: true })
  const { output, entries } = send(['a-site', address])
  assert.match(output, /not signed in/)
  assert.deepEqual(entries, [])
})
