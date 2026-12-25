// The service as `wrangler dev` runs it, on this machine only, with a key pair
// of its own and storage that is deleted afterwards. Needs no account.
import { spawn } from 'node:child_process'
import { generateKeyPairSync, sign } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after } from 'node:test'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const storage = mkdtempSync(join(tmpdir(), 'riselight-connection-'))
const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
const { x, y } = publicKey.export({ format: 'jwk' })
export const publicPoint = Buffer.concat([Buffer.from([4]), Buffer.from(x, 'base64url'), Buffer.from(y, 'base64url')]).toString('base64url')

/** Something our server signed. */
export const statement = body => {
  const payload = Buffer.from(JSON.stringify({ at: Date.now(), exp: Date.now() + 60_000, ...body })).toString('base64url')
  return `${payload}.${sign('sha256', Buffer.from(payload), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`
}

const probe = createServer().listen(0, '127.0.0.1')
await once(probe, 'listening')
const { port } = probe.address()
probe.close()
export const origin = `http://127.0.0.1:${port}`

let service
export const start = async () => {
  service = spawn(process.execPath, [
    join(root, 'node_modules/wrangler/bin/wrangler.js'), 'dev', '--ip', '127.0.0.1', '--port', String(port), '--inspector-port', '0',
    '--persist-to', storage, '--var', `CONNECTION_PUBLIC_KEY:${publicPoint}`
  ], { cwd: root, detached: true, stdio: 'ignore', env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1' } })
  for (let tries = 0; tries < 300; tries++) {
    if (await fetch(origin).then(response => response.status === 404, () => false)) return
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error('The service did not start')
}
/** Without warning, as a crash would. */
export const kill = async () => {
  if (!service) return
  const gone = once(service, 'exit')
  process.kill(-service.pid, 'SIGKILL')
  await gone
  service = null
}
after(async () => {
  await kill()
  rmSync(storage, { recursive: true, force: true })
})
