// Two real browser pages, a nursery iPad and a phone, find each other through
// the service and connect directly, each checking the other's grant. No camera
// and no LiveKit. Browsers hide a page's network address behind a `.local` name,
// which a test browser may not be able to look up, so this Mac's own address is
// put in its place: whether two devices find each other on Wi-Fi is not tested.
// Uses the site's Playwright, so it is run by hand:
//
//   npm run test:browsers      (after `npm ci` and `npx playwright install webkit chromium` in the root)
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { before, test } from 'node:test'
import { networkInterfaces } from 'node:os'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { origin, publicPoint, start, statement } from './local.mjs'

const { chromium, webkit } = createRequire(new URL('../../../package.json', import.meta.url))('@playwright/test')

const { outputFiles: [{ text: protocol }] } = await build({
  entryPoints: [fileURLToPath(new URL('../../../utils/connectionProtocol.ts', import.meta.url))],
  bundle: true, write: false, format: 'iife', globalName: 'protocol'
})

const address = Object.values(networkInterfaces()).flat().find(({ family, internal }) => family === 'IPv4' && !internal)?.address ?? '127.0.0.1'

/** Runs in the page. The shared part of both ends. */
const setUp = address => {
  const fingerprintOf = sdp => /^a=fingerprint:sha-256 (\S+)/im.exec(sdp)?.[1].toUpperCase()
  const gathered = peer => new Promise(resolve => {
    if (peer.iceGatheringState === 'complete') return resolve()
    peer.addEventListener('icegatheringstatechange', () => peer.iceGatheringState === 'complete' && resolve())
    setTimeout(resolve, 3000)
  })
  window.identity = async () => {
    const certificate = await RTCPeerConnection.generateCertificate({ name: 'ECDSA', namedCurve: 'P-256' })
    const probe = new RTCPeerConnection({ certificates: [certificate] })
    probe.createDataChannel('probe')
    const { sdp } = await probe.createOffer()
    probe.close()
    window.certificate = certificate
    return fingerprintOf(sdp)
  }
  window.described = async (peer, description) => {
    await peer.setLocalDescription(description)
    await gathered(peer)
    return peer.localDescription.sdp.replace(/[\w-]+\.local/g, address)
  }
  window.checked = async (publicKey, grant, sdp, wanted) => {
    const read = await protocol.readStatement(await protocol.importPublicKey(publicKey), grant, 'stream')
    if (!read || read.fingerprint !== fingerprintOf(sdp) || Object.entries(wanted).some(([name, value]) => read[name] !== value)) throw new Error('This grant does not hold')
  }
  window.connect = (url, ticket, hear) => new Promise((resolve, reject) => {
    const socket = new WebSocket(url, [protocol.SOCKET_PROTOCOL, protocol.TICKET_PROTOCOL_PREFIX + ticket])
    socket.onmessage = ({ data }) => {
      const message = JSON.parse(data)
      if (message.type === 'welcome') resolve(message => socket.send(JSON.stringify(message)))
      hear(message)
    }
    socket.onclose = ({ code }) => reject(new Error(`Closed: ${code}`))
  })
}

const beTheNursery = async ({ url, ticket, grant, publicKey, nursery }) => {
  const send = await window.connect(url, ticket, async message => {
    if (message.type !== 'offer') return
    const { from, session, sdp } = message
    try {
      await window.checked(publicKey, message.grant, sdp, { kind: 'member', nursery, device: from })
    } catch {
      return send({ type: 'refused', session, reason: 'grant' })
    }
    const peer = window.peer = new RTCPeerConnection({ certificates: [window.certificate] })
    peer.ondatachannel = ({ channel }) => { channel.onmessage = ({ data }) => channel.send(`heard ${data}`) }
    await peer.setRemoteDescription({ type: 'offer', sdp })
    send({ type: 'answer', session, sdp: await window.described(peer, await peer.createAnswer()), grant })
  })
  send({ type: 'direct', ready: true })
}

const beThePhone = async ({ url, ticket, grant, publicKey, nursery, session }) => {
  const peer = window.peer = new RTCPeerConnection({ certificates: [window.certificate] })
  const channel = peer.createDataChannel('link')
  const reply = new Promise(resolve => {
    channel.onopen = () => channel.send('hello')
    channel.onmessage = ({ data }) => resolve(data)
  })
  const sdp = await window.described(peer, await peer.createOffer())
  return new Promise((resolve, reject) => {
    setTimeout(() => reject(new Error('Not connected in 20 seconds')), 20_000)
    window.connect(url, ticket, async message => {
      if (message.type === 'refused') resolve(`refused: ${message.reason}`)
      if (message.type !== 'answer' || message.session !== session) return
      try {
        await window.checked(publicKey, message.grant, message.sdp, { kind: 'nursery', nursery })
        await peer.setRemoteDescription({ type: 'answer', sdp: message.sdp })
        resolve(await reply)
      } catch (error) {
        reject(error)
      }
    }).then(send => send({ type: 'offer', session, sdp, grant }), reject)
  })
}

const pages = createServer((_, reply) => reply.setHeader('content-type', 'text/html').end('<!doctype html><title>Test</title>')).listen(0, '127.0.0.1')
await once(pages, 'listening')
before(start)

for (const [name, type] of Object.entries({ chromium, webkit })) {
  test(`${name}: a phone and an iPad connect directly`, { timeout: 90_000 }, async t => {
    const browser = await type.launch()
    t.after(() => browser.close())
    const nursery = randomUUID()
    const url = `${origin.replace('http', 'ws')}/v1/nurseries/${nursery}/socket`
    const device = async (kind, changes = {}) => {
      const page = await (await browser.newContext()).newPage()
      await page.goto(`http://127.0.0.1:${pages.address().port}`)
      await page.addScriptTag({ content: protocol })
      await page.evaluate(setUp, address)
      const claims = { kind, nursery, device: randomUUID() }
      return {
        page,
        given: {
          url, nursery, publicKey: publicPoint, session: randomUUID(),
          ticket: statement({ aud: 'device', ...claims, ...(kind === 'member' && { purpose: 'video' }) }),
          grant: statement({ aud: 'stream', ...claims, fingerprint: await page.evaluate(() => window.identity()), ...changes })
        }
      }
    }
    const iPad = await device('nursery')
    await iPad.page.evaluate(beTheNursery, iPad.given)
    const phone = await device('member')
    assert.equal(await phone.page.evaluate(beThePhone, phone.given), 'heard hello')

    // A grant for another certificate passes the service, which can't tell, and not the iPad.
    const thief = await device('member', { fingerprint: Array(32).fill('AB').join(':') })
    assert.equal(await thief.page.evaluate(beThePhone, thief.given), 'refused: grant')
  })
}
test.after(() => pages.close())
