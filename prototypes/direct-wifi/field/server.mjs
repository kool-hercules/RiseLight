// The home test: node prototypes/direct-wifi/field/server.mjs
// Serves two pages to an iPad and a phone on this Wi-Fi, passes their set-up
// messages along, and writes down what they measure. Sound and picture go from
// one to the other and never through here. No LiveKit, database or internet.
import { execFileSync } from 'node:child_process'
import { randomInt, randomUUID, timingSafeEqual } from 'node:crypto'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { lanAddress } from '../server.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const FILES = { '/': 'field/index.html', '/shared.mjs': 'field/shared.mjs', '/nursery.mjs': 'field/nursery.mjs', '/parent.mjs': 'field/parent.mjs', '/soundRule.mjs': 'core/soundRule.mjs' }
const TYPES = { '.html': 'text/html; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8' }
const HOURS = 3_600_000

// A certificate for this run only. Its key is deleted from disk straight away.
const makeCertificate = host => {
  const dir = mkdtempSync(join(tmpdir(), 'direct-wifi-'))
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-sha256', '-days', '2',
      '-subj', `/CN=${host}`, ...[`subjectAltName=IP:${host}`, 'basicConstraints=critical,CA:FALSE', 'keyUsage=critical,digitalSignature', 'extendedKeyUsage=serverAuth'].flatMap(text => ['-addext', text]),
      '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem')], { stdio: 'pipe' })
    return { key: readFileSync(join(dir, 'key.pem')), cert: readFileSync(join(dir, 'cert.pem')) }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// Second way in, for when Safari won't go past its warning: a root to install
// for a day. It may vouch only for this Mac's address, and its key is gone
// before anyone can download it.
const HOURS_TRUSTED = 24
const makeInstallable = host => {
  const dir = mkdtempSync(join(tmpdir(), 'direct-wifi-'))
  const at = name => join(dir, name)
  const run = (...args) => execFileSync('openssl', args, { stdio: 'pipe' })
  const key = name => ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-sha256', '-keyout', at(name)]
  try {
    run('req', '-x509', ...key('root.key'), '-days', '1', '-subj', '/CN=Home Wi-Fi test (delete me)', '-out', at('root.pem'),
      '-addext', 'basicConstraints=critical,CA:TRUE,pathlen:0', '-addext', 'keyUsage=critical,keyCertSign',
      '-addext', `nameConstraints=critical,permitted;IP:${host}/255.255.255.255,permitted;DNS:home-wifi-test.invalid,permitted;email:home-wifi-test.invalid`)
    run('req', '-new', ...key('leaf.key'), '-subj', '/O=Home Wi-Fi test', '-out', at('leaf.csr'))
    writeFileSync(at('ext'), `subjectAltName=IP:${host}\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\n`)
    run('x509', '-req', '-in', at('leaf.csr'), '-CA', at('root.pem'), '-CAkey', at('root.key'), '-CAcreateserial', '-days', '1', '-sha256', '-extfile', at('ext'), '-out', at('leaf.pem'))
    rmSync(at('root.key'))
    const root = readFileSync(at('root.pem'), 'utf8')
    const id = randomUUID()
    const profile = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>PayloadType</key><string>Configuration</string><key>PayloadVersion</key><integer>1</integer>
<key>PayloadIdentifier</key><string>local.homewifitest</string><key>PayloadUUID</key><string>${id}</string>
<key>PayloadDisplayName</key><string>Home Wi-Fi test (delete me)</string>
<key>PayloadDescription</key><string>Lets Safari open the test page on this Mac without a warning. Works for one address only, for one day.</string>
<key>PayloadRemovalDisallowed</key><false/>
<key>RemovalDate</key><date>${new Date(Date.now() + HOURS_TRUSTED * HOURS).toISOString().replace(/\.\d+/, '')}</date>
<key>PayloadContent</key><array><dict>
<key>PayloadType</key><string>com.apple.security.root</string><key>PayloadVersion</key><integer>1</integer>
<key>PayloadIdentifier</key><string>local.homewifitest.root</string><key>PayloadUUID</key><string>${randomUUID()}</string>
<key>PayloadDisplayName</key><string>Home Wi-Fi test certificate</string>
<key>PayloadContent</key><data>${root.replace(/-----[^-]+-----|\s/g, '')}</data>
</dict></array></dict></plist>`
    return { root, profile, tls: { key: readFileSync(at('leaf.key')), cert: readFileSync(at('leaf.pem'), 'utf8') + root } }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
const installPage = secureUrl => `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Home Wi-Fi test</title>
<body style="font:19px/1.45 system-ui;margin:24px auto;max-width:640px;padding:0 16px;background:#0b0f1a;color:#f4f6fb"><style>a.b{display:block;padding:16px;margin:12px 0;background:#3b6fe0;color:#fff;border-radius:14px;text-align:center;font-weight:600;text-decoration:none}li{margin:10px 0}</style>
<h1 style="font-size:24px">Set up this device</h1><ol>
<li><a class="b" href="/profile">Download the test profile</a>Tap <b>Allow</b>, then <b>Close</b>.</li>
<li>Open the <b>Settings</b> app. Tap <b>Profile Downloaded</b> near the top, or General, then VPN &amp; Device Management. Tap <b>Install</b>, enter the passcode, and tap <b>Install</b> again.</li>
<li>In Settings, go to <b>General, About, Certificate Trust Settings</b> (at the bottom). Turn on <b>Home Wi-Fi test (delete me)</b> and tap <b>Continue</b>.</li>
<li>Come back here:<a class="b" href="${secureUrl}">Open the test</a></li></ol>
<p><b>Afterwards, remove it:</b> Settings, General, VPN &amp; Device Management, <b>Home Wi-Fi test (delete me)</b>, <b>Remove Profile</b>.</p>`

export const startFieldServer = async ({ install = false, port = install ? 17880 : 17870, results, code = String(randomInt(100_000, 1_000_000)), onStop = () => {} }) => {
  const host = lanAddress()
  const network = host.split('.').slice(0, 3).join('.')
  mkdirSync(results, { recursive: true })
  const log = join(results, `run-${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`)
  const boxes = { nursery: { boot: null, seq: 0, messages: [] }, parent: { boot: null, seq: 0, messages: [] } }
  const waiting = { nursery: new Set(), parent: new Set() }
  // Different wrong codes, so a page left open from an earlier run can't use up the limit.
  const wrong = new Set()

  const right = given => {
    if (wrong.size >= 30) return false
    const ok = typeof given === 'string' && given.length === code.length && timingSafeEqual(Buffer.from(given), Buffer.from(code))
    if (!ok) wrong.add(String(given).slice(0, 20))
    return ok
  }
  const put = (role, message) => {
    boxes[role].messages.push({ seq: ++boxes[role].seq, ...message })
    for (const wake of waiting[role]) wake()
  }
  const other = role => role === 'nursery' ? 'parent' : 'nursery'
  const write = (role, events) => appendFileSync(log, events.map(event => `${JSON.stringify({ role, ...event })}\n`).join(''))

  const routes = {
    // A page (re)loaded: forget what was meant for the previous one.
    hello: ({ role, boot }) => {
      boxes[role] = { boot, seq: boxes[role].seq, messages: [] }
      write(role, [{ at: Date.now(), name: 'server-hello' }])
      put(other(role), { type: 'other-here' })
      return { after: boxes[role].seq, otherHere: Boolean(boxes[other(role)].boot), serverTime: Date.now(), mac: host }
    },
    send: ({ role, message }) => { put(other(role), message); return {} },
    poll: async ({ role, boot, after }, request) => {
      if (boxes[role].boot !== boot) return { replaced: true }
      const news = () => boxes[role].messages.filter(({ seq }) => seq > after)
      if (!news().length) {
        await new Promise(resolve => {
          const done = () => { clearTimeout(timer); waiting[role].delete(done); resolve() }
          const timer = setTimeout(done, 15_000)
          waiting[role].add(done)
          request.on('close', done)
        })
      }
      return { messages: news() }
    },
    events: ({ role, events }) => { write(role, events.slice(0, 5000)); return {} },
    stop: () => { setTimeout(() => { close(); onStop() }, 300); return {} }
  }

  const installable = install ? makeInstallable(host) : null
  // Who knocked, when, and what became of it: the first thing to read when a page won't open.
  const knocks = join(results, 'connections.txt')
  const knock = (socket, what) => appendFileSync(knocks, `${new Date().toLocaleTimeString()} ${socket?.remoteAddress ?? '?'} ${what}\n`)
  const page = (title, text) => `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title><body style="font:20px/1.4 system-ui;margin:32px;background:#0b0f1a;color:#f4f6fb"><h1>${title}</h1><p>${text}</p>`
  const local = socket => (socket.remoteAddress ?? '').replace('::ffff:', '').startsWith(`${network}.`)
  const elsewhere = page('Not on the same Wi-Fi', 'The Mac can see this device, but it is on another network. Turn off any VPN here, join the same Wi-Fi as the Mac (not the guest one), and reload.')

  const secure = https.createServer(installable?.tls ?? makeCertificate(host), async (request, response) => {
    const reply = (status, body, type = 'application/json') => {
      response.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' })
      response.end(body)
    }
    try {
      // Only this Wi-Fi, even if something forwards a port here.
      if (!local(request.socket)) { knock(request.socket, 'refused: another network'); return reply(403, elsewhere, TYPES['.html']) }
      const { pathname } = new URL(request.url, 'https://localhost')
      if (request.method === 'GET') {
        knock(request.socket, `GET ${pathname} (asked for ${request.headers.host}) ${request.headers['user-agent']}`)
        const file = FILES[pathname]
        return file ? reply(200, await readFile(join(root, file)), TYPES[extname(file)]) : reply(404, page('Nothing here', `Open ${host}:${port}`), TYPES['.html'])
      }
      let body = ''
      for await (const chunk of request) { body += chunk; if (body.length > 4_000_000) return reply(413, '{}') }
      const data = JSON.parse(body)
      if (!right(data.code)) { knock(request.socket, 'refused: wrong code'); return reply(401, '{"error":"wrong code"}') }
      const route = Object.hasOwn(routes, pathname.slice(1)) ? routes[pathname.slice(1)] : null
      if (!route || !Object.hasOwn(boxes, data.role)) return reply(404, '{}')
      reply(200, JSON.stringify(await route(data, response)))
    } catch (error) {
      if (!response.headersSent) reply(500, JSON.stringify({ error: error.message }))
    }
  })
  secure.keepAliveTimeout = 60_000
  secure.on('tlsClientError', (error, socket) => knock(socket, `secure connection not finished: ${error.code}. Normal once or twice, while the browser shows its warning`))
  // Typed without https://, an address means plain http, which a secure server
  // just hangs up on ("connection closed"). Send those to the right place.
  const plain = http.createServer((request, response) => {
    knock(request.socket, `plain http ${request.url.split('?')[0]}, ${installable ? 'set-up page' : 'sent to https'}. ${request.headers['user-agent']}`)
    if (!local(request.socket)) { response.writeHead(403, { 'content-type': TYPES['.html'] }); return response.end(elsewhere) }
    if (installable) {
      const { pathname, search } = new URL(request.url, 'http://localhost')
      if (pathname === '/profile') {
        response.writeHead(200, { 'content-type': 'application/x-apple-aspen-config', 'content-disposition': 'attachment; filename="home-wifi-test.mobileconfig"', 'cache-control': 'no-store' })
        return response.end(installable.profile)
      }
      const code = /^\?c=\d{6}$/.test(search) ? search : ''
      response.writeHead(200, { 'content-type': TYPES['.html'], 'cache-control': 'no-store' })
      return response.end(installPage(`https://${host}:${port}/${code}`))
    }
    response.writeHead(302, { location: `https://${host}:${port}${request.url.startsWith('/') ? request.url : '/'}`, 'cache-control': 'no-store' })
    response.end()
  })
  const sockets = new Set()
  const server = net.createServer(socket => {
    sockets.add(socket)
    socket.on('error', () => {})
    socket.on('close', () => sockets.delete(socket))
    socket.once('data', first => {
      socket.pause()
      socket.unshift(first)
      // 22 opens every TLS handshake.
      ;(first[0] === 22 ? secure : plain).emit('connection', socket)
      process.nextTick(() => socket.resume())
    })
  })
  const close = () => { server.close(); for (const socket of sockets) socket.destroy() }
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve) })
  return { host, port, code, log, close, root: installable?.root, url: `https://${host}:${port}` }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const install = process.argv.includes('--install')
  const results = process.argv.slice(2).find(text => !text.startsWith('--')) ?? join(root, `../../.context/field-test${install ? '-install' : ''}`)
  const pidFile = join(results, 'server.pid')
  const end = why => { console.log(`Stopped: ${why}`); rmSync(pidFile, { force: true }); process.exit() }
  const server = await startFieldServer({ install, results, code: process.env.FIELD_CODE, onStop: () => end('from the page') })
  const { default: QRCode } = await import('qrcode')
  // Not "#code": after "Visit Website", iPhone Safari never loads an address with a # in it.
  await QRCode.toFile(join(results, 'open-this.png'), `${install ? server.url.replace('https', 'http') : server.url}/?c=${server.code}`, { width: 480, margin: 3 })
  writeFileSync(pidFile, String(process.pid))
  writeFileSync(join(results, 'address.txt'), `${server.url}\n${server.code}\n${server.log}\n`)
  console.log(`Address  ${install ? server.url.replace('https', 'http') : server.url}\nCode     ${server.code}\nResults  ${server.log}\nStops by itself after 12 hours, or: kill ${process.pid}`)
  setTimeout(() => { server.close(); end('12 hours are up') }, 12 * HOURS)
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { server.close(); end(signal) })
}
