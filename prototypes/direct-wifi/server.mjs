// Stand-in for RiseLight's API, for this prototype only: devices, media tokens,
// direct grants, revocation, signaling, and a UDP relay the tests can cut.
// Everything is in memory. It only ever talks to the LiveKit server it is given.
import { randomBytes, randomInt } from 'node:crypto'
import dgram from 'node:dgram'
import { readFile } from 'node:fs/promises'
import http from 'node:http'
import { createRequire } from 'node:module'
import { networkInterfaces } from 'node:os'
import { extname, join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AccessToken, RoomServiceClient } from 'livekit-server-sdk'
import { WebSocketServer } from 'ws'
import { createSigner } from './core/grant.mjs'

const here = fileURLToPath(new URL('.', import.meta.url))
const liveKitClient = join(createRequire(import.meta.url).resolve('livekit-client'), '..', 'livekit-client.esm.mjs')
const HOURS = 3_600_000

// DIRECT_WIFI_HOST overrides it: with a VPN on, a simulator offers only the VPN's address.
export const lanAddress = () => process.env.DIRECT_WIFI_HOST ?? Object.entries(networkInterfaces())
  .filter(([name]) => name.startsWith('en'))
  .flatMap(([, list]) => list).find(({ family, internal }) => family === 'IPv4' && !internal)?.address ?? '127.0.0.1'

export const startServer = async ({ port, liveKitPort, apiKey, apiSecret, code = String(randomInt(100_000, 1_000_000)) }) => {
  const host = lanAddress()
  const signer = await createSigner()
  const rooms = new RoomServiceClient(`http://127.0.0.1:${liveKitPort}`, apiKey, apiSecret)
  const devices = new Map()
  const nurseries = new Map()
  const sockets = new Map()
  const relays = new Map()

  const newRoom = () => `proto-${randomBytes(8).toString('hex')}`
  const denied = (status, message) => Object.assign(new Error(message), { status })
  const allowed = device => Boolean(device && !device.revoked && (!device.accessEndsAt || device.accessEndsAt > Date.now()))
  const authenticate = (id, secret) => {
    const device = devices.get(id)
    if (!device || device.secret !== secret || !allowed(device)) throw denied(401, 'no access')
    return device
  }

  // One UDP socket stands in for each side, so either device only ever sees the
  // relay's address and cutting it is a silent loss, like walking out of range.
  const relayFor = async session => {
    if (relays.has(session)) return relays.get(session)
    const relay = { cut: false, bytes: 0, side: {} }
    relays.set(session, relay)
    const open = () => new Promise(resolve => { const s = dgram.createSocket('udp4'); s.bind(0, '0.0.0.0', () => resolve(s)) })
    relay.side.offer = { socket: await open(), peer: null }
    relay.side.answer = { socket: await open(), peer: null }
    for (const [from, to] of [['offer', 'answer'], ['answer', 'offer']]) {
      // A packet for `from`'s stand-in was sent by the other side.
      relay.side[from].socket.on('message', (data, info) => {
        relay.side[to].peer = info
        const target = relay.side[from].peer
        if (relay.cut || !target) return
        relay.bytes += data.length
        relay.side[to].socket.send(data, target.port, target.address)
      })
    }
    return relay
  }
  const throughRelay = async (session, side, sdp) => {
    const { socket } = (await relayFor(session)).side[side]
    const lines = sdp.split('\r\n').filter(line => !line.startsWith('a=candidate'))
    const candidate = `a=candidate:1 1 udp 2122260223 ${host} ${socket.address().port} typ host generation 0`
    return lines.flatMap(line => line.startsWith('a=ice-ufrag') ? [candidate, line] : [line]).join('\r\n')
  }

  const push = (id, message) => sockets.get(id)?.readyState === 1 && sockets.get(id).send(JSON.stringify(message))

  const routes = {
    // Setup, with the code printed at start. Not how the app pairs.
    'POST /admin/device': ({ code: given, id, kind, nurseryId, accessEndsAt }) => {
      if (given !== code) throw denied(403, 'wrong code')
      if (!nurseries.has(nurseryId)) nurseries.set(nurseryId, { room: newRoom(), fingerprint: null, device: null })
      const device = { id, kind, nurseryId, accessEndsAt, secret: randomBytes(16).toString('hex'), revoked: false }
      devices.set(id, device)
      if (kind === 'nursery') nurseries.get(nurseryId).device = id
      return { id, secret: device.secret, nurseryId }
    },
    // As the app does it: end the access, move the nursery to a new room, close
    // the old one. That closing is also what tells the iPad to look again.
    'POST /admin/revoke': async ({ code: given, id, tellNursery = true }) => {
      if (given !== code) throw denied(403, 'wrong code')
      const device = devices.get(id)
      device.revoked = true
      if (!tellNursery) return {}
      const nursery = nurseries.get(device.nurseryId)
      const old = nursery.room
      nursery.room = newRoom()
      push(nursery.device, { type: 'access-changed' })
      await rooms.deleteRoom(old).catch(() => undefined)
      return {}
    },
    'POST /admin/relay': ({ code: given, session, cut }) => {
      if (given !== code) throw denied(403, 'wrong code')
      const relay = relays.get(session)
      if (cut !== undefined) relay.cut = cut
      return { bytes: relay.bytes, cut: relay.cut }
    },
    'POST /token': async ({ id, secret, purpose = 'audio' }) => {
      const device = authenticate(id, secret)
      const token = new AccessToken(apiKey, apiSecret, { identity: `${id}:${purpose}`, ttl: '2m', metadata: JSON.stringify({ role: device.kind, direct: 1 }) })
      const { room } = nurseries.get(device.nurseryId)
      token.addGrant({ roomJoin: true, room, canPublish: device.kind === 'nursery', canPublishData: true, canSubscribe: device.kind === 'parent' })
      return { token: await token.toJwt(), wsUrl: `ws://${host}:${liveKitPort}` }
    },
    // Both certificates pass through the signed-in API, so whoever carries the
    // signaling cannot put itself in the middle.
    'POST /direct': async ({ id, secret, fingerprint }) => {
      const device = authenticate(id, secret)
      const nursery = nurseries.get(device.nurseryId)
      if (device.kind === 'nursery') {
        nursery.fingerprint = fingerprint
        return { publicKey: signer.publicKey }
      }
      const expiresAt = Math.min(Date.now() + 12 * HOURS, device.accessEndsAt ?? Infinity)
      return {
        nurseryDevice: nursery.device,
        nurseryFingerprint: nursery.fingerprint,
        grant: await signer.sign({ nurseryId: device.nurseryId, deviceId: id, fingerprint, expiresAt })
      }
    },
    // The iPad asks who may still watch, after its room closed or on a push.
    'POST /access': ({ id, secret }) => {
      const nursery = authenticate(id, secret)
      return { allowed: [...devices.values()].filter(d => d.kind === 'parent' && d.nurseryId === nursery.nurseryId && allowed(d)).map(d => d.id) }
    },
    'POST /relay-sdp': async ({ id, secret, session, side, sdp }) => {
      authenticate(id, secret)
      return { sdp: await throughRelay(session, side, sdp) }
    }
  }

  const types = { '.html': 'text/html', '.mjs': 'text/javascript', '.js': 'text/javascript' }
  const server = http.createServer(async (request, response) => {
    const { pathname } = new URL(request.url, 'http://localhost')
    const reply = (status, body, type = 'application/json') => {
      response.writeHead(status, { 'content-type': type, 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type', 'cache-control': 'no-store' })
      response.end(body)
    }
    if (request.method === 'OPTIONS') return reply(204, '')
    const route = routes[`${request.method} ${pathname}`]
    try {
      if (route) {
        let body = ''
        for await (const chunk of request) body += chunk
        return reply(200, JSON.stringify(await route(JSON.parse(body || '{}'))))
      }
      if (pathname === '/livekit-client.mjs') return reply(200, await readFile(liveKitClient), types['.mjs'])
      const file = normalize(pathname)
      if (!/^\/(web|core)\/[\w.]+$/.test(file)) return reply(404, '{}')
      reply(200, await readFile(join(here, file)), types[extname(file)])
    } catch (error) {
      reply(error.status ?? 500, JSON.stringify({ error: error.message }))
    }
  })

  // Signaling without LiveKit: a stand-in for a small presence service. The
  // server names the sender, so one phone can't speak for another.
  const webSockets = new WebSocketServer({ server, path: '/signal' })
  webSockets.on('connection', (socket, request) => {
    const query = new URL(request.url, 'http://localhost').searchParams
    let device
    try { device = authenticate(query.get('id'), query.get('secret')) } catch { return socket.close(4401) }
    sockets.set(device.id, socket)
    const nursery = nurseries.get(device.nurseryId)
    const presence = () => {
      for (const { id, nurseryId, kind } of devices.values()) {
        if (kind === 'parent' && nurseryId === device.nurseryId) push(id, { type: 'presence', nursery: sockets.has(nursery.device) })
      }
    }
    presence()
    socket.on('message', data => {
      if (!allowed(device)) return socket.close(4401)
      const message = JSON.parse(data)
      const to = device.kind === 'nursery' ? message.to : nursery.device
      if (devices.get(to)?.nurseryId === device.nurseryId) push(to, { ...message, from: device.id })
    })
    socket.on('close', () => {
      if (sockets.get(device.id) !== socket) return
      sockets.delete(device.id)
      presence()
    })
  })

  await new Promise(resolve => server.listen(port, '0.0.0.0', resolve))
  return {
    code, host, port: server.address().port,
    close: () => {
      for (const { side } of relays.values()) for (const { socket } of Object.values(side)) socket.close()
      for (const socket of sockets.values()) socket.terminate()
      server.closeAllConnections()
      server.close()
    }
  }
}
