// The app for the lab: the built site with its real security headers, and the
// real server functions on a throwaway Postgres. Bundled by lab.mjs.
import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { extname, join, normalize } from 'node:path'
import pg from 'pg'
import { useQueryForTests } from '../../../netlify/functions/_lib/db'
import bootstrap from '../../../netlify/functions/monitor-bootstrap'
import familyDevices from '../../../netlify/functions/family-devices'
import familyInvites from '../../../netlify/functions/family-invites'
import mediaToken from '../../../netlify/functions/media-token'
import nurseries from '../../../netlify/functions/nurseries'
import nurseryClaims from '../../../netlify/functions/nursery-claims'
import pairingInvites from '../../../netlify/functions/pairing-invites'
import pairingRedeem from '../../../netlify/functions/pairing-redeem'
import pairingRequests from '../../../netlify/functions/pairing-requests'
import { expireSitters } from '../../../netlify/functions/expire-sitters'

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 12 })
useQueryForTests(async (text, params) => (await pool.query(text, params)).rows)

const routes = [
  ['/monitor-bootstrap', bootstrap], ['/pairing-invites/redeem', pairingRedeem], ['/pairing-invites', pairingInvites],
  ['/pairing-requests', pairingRequests], ['/family-devices', familyDevices], ['/family-invites', familyInvites],
  ['/media-token', mediaToken], ['/nursery-claims', nurseryClaims], ['/nurseries', nurseries]
] as const

const site = '/site'
const headers = Object.fromEntries(readFileSync(join(site, '_headers'), 'utf8').split('\n').slice(1)
  .filter(line => line.startsWith('  ')).map(line => [line.slice(2, line.indexOf(':')), line.slice(line.indexOf(':') + 2)])
  .filter(([name]) => name !== 'Strict-Transport-Security' && name !== 'Content-Type'))
const types: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp', '.webmanifest': 'application/manifest+json' }
let caller = 0

createServer(async (request, response) => {
  const url = new URL(request.url ?? '/', 'http://localhost:4310')
  try {
    if (url.pathname === '/lab/expire-sitters') {
      // Pretend it is a quarter hour, when connected phones are always checked.
      const now = url.searchParams.has('quarter') ? new Date(Math.floor(Date.now() / 900_000) * 900_000) : new Date()
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(await expireSitters(now).catch(error => ({ error: String(error) }))))
      return
    }
    // The bare LiveKit client for a removed person's tampered app: no CSP.
    if (url.pathname.startsWith('/lab/')) {
      const file = url.pathname === '/lab/tampered.js' ? await readFile('/lab/tampered.js') : '<!doctype html><script src="/lab/tampered.js"></script>'
      response.writeHead(200, { 'content-type': url.pathname.endsWith('.js') ? 'text/javascript' : 'text/html' }).end(file)
      return
    }
    const route = routes.find(([path]) => url.pathname === path || url.pathname.startsWith(`${path}/`))
    if (route) {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(chunk as Buffer)
      const answer = await route[1](new Request(url, {
        method: request.method, headers: request.headers as Record<string, string>, body: chunks.length ? Buffer.concat(chunks) : undefined
      }), { ip: `10.9.${(caller >> 8) & 255}.${caller++ & 255}` } as never)
      response.writeHead(answer.status, Object.fromEntries(answer.headers)).end(await answer.text())
      return
    }
    const path = normalize(url.pathname.endsWith('/') ? `${url.pathname}index.html` : url.pathname)
    response.writeHead(200, { ...headers, 'content-type': types[extname(path)] ?? 'application/octet-stream', 'cache-control': 'no-cache' }).end(await readFile(join(site, path)))
  } catch (error) {
    if ((error as { code?: string }).code !== 'ENOENT') console.error(error)
    response.writeHead(404, headers).end('Not found')
  }
}).listen(4310, () => console.log('lab app on http://localhost:4310'))
