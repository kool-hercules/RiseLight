// send-keys.mjs with stand-ins for both command line tools: each side gets its
// half, the halves match, and neither is ever printed.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createPrivateKey, createPublicKey } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('../scripts/send-keys.mjs', import.meta.url))
const tools = mkdtempSync(join(tmpdir(), 'riselight-keys-'))
after(() => rmSync(tools, { recursive: true, force: true }))

const stand = (name, exit = 0) => writeFileSync(join(tools, name), `#!/usr/bin/env node
const fs = require('node:fs')
const call = { tool: '${name}', args: process.argv.slice(2), input: fs.readFileSync(0, 'utf8') }
fs.appendFileSync(${JSON.stringify(join(tools, 'calls'))}, JSON.stringify(call) + '\\n')
console.log(JSON.stringify(call)); console.error(JSON.stringify(call)); process.exit(${exit})
`, { mode: 0o755 })
const send = (...args) => {
  writeFileSync(join(tools, 'calls'), '')
  const { status, stdout, stderr } = spawnSync(process.execPath, [script, ...args], {
    encoding: 'utf8', env: { ...process.env, PATH: `${tools}${delimiter}${process.env.PATH}` }
  })
  const calls = readFileSync(join(tools, 'calls'), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
  return { status, output: stdout + stderr, calls }
}
const address = 'https://riselight-connection.example.workers.dev'

test('gives each side its matching half and prints neither', () => {
  stand('wrangler')
  stand('netlify')
  const { status, output, calls: [cloudflare, url, key, ...more] } = send('a-site', address)
  assert.equal(status, 0, output)
  assert.deepEqual(more, [])
  assert.deepEqual([cloudflare.tool, ...cloudflare.args], ['wrangler', 'secret', 'put', 'CONNECTION_PUBLIC_KEY'])
  const production = ['--context', 'production', '--site', 'a-site', '--force']
  assert.deepEqual(url.args, ['env:set', 'CONNECTION_SERVICE_URL', address, ...production])
  const secret = key.args[2]
  assert.deepEqual(key.args, ['env:set', 'CONNECTION_SIGNING_KEY', secret, ...production, '--secret'])

  const { x, y } = createPublicKey(createPrivateKey({ key: Buffer.from(secret, 'base64url'), format: 'der', type: 'pkcs8' })).export({ format: 'jwk' })
  const point = Buffer.concat([Buffer.from([4]), Buffer.from(x, 'base64url'), Buffer.from(y, 'base64url')])
  assert.equal(cloudflare.input, point.toString('base64url'))
  assert.ok(!output.includes(secret) && !output.includes(cloudflare.input))
})

test('stops at the first failure, still printing neither', () => {
  stand('wrangler')
  stand('netlify', 1)
  const { status, output, calls } = send('a-site', address)
  assert.equal(status, 1)
  assert.equal(calls.length, 2)
  assert.match(output, /CONNECTION_SERVICE_URL on Netlify: failed/)
  assert.ok(!output.includes(calls[0].input))
})

test('refuses a wrong address before making anything', () => {
  for (const wrong of [undefined, 'http://example.com', `${address}/`]) {
    const { status, calls } = send('a-site', ...(wrong ? [wrong] : []))
    assert.equal(status, 1)
    assert.deepEqual(calls, [])
  }
})
