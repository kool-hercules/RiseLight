export const query = new URLSearchParams(location.search)
export const base = query.get('server') ? `http://${query.get('server')}` : location.origin
export const me = { id: query.get('id'), secret: query.get('secret') }
export const now = () => performance.now()
export const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

export const events = []
export const log = (name, detail = {}) => {
  events.push({ at: Date.now(), name, ...detail })
  const out = document.querySelector('#log')
  if (out) out.textContent = `${new Date().toLocaleTimeString()} ${name} ${JSON.stringify(detail)}\n${out.textContent}`.slice(0, 6000)
}

export const api = async (path, body = {}) => {
  const response = await fetch(`${base}${path}`, { method: 'POST', body: JSON.stringify({ ...me, ...body }) })
  if (!response.ok) throw Object.assign(new Error((await response.json()).error), { status: response.status })
  return response.json()
}

export const liveKit = () => import(`${query.get('livekit') ?? ''}/livekit-client.mjs`)

/** A direct connection offers this Wi-Fi's own addresses only: no STUN, no TURN. */
export const createPeer = async () => {
  const certificate = await RTCPeerConnection.generateCertificate({ name: 'ECDSA', namedCurve: 'P-256' })
  return new RTCPeerConnection({ iceServers: [], bundlePolicy: 'max-bundle', certificates: [certificate] })
}

export const gathered = async peer => {
  if (peer.iceGatheringState !== 'complete') {
    await Promise.race([wait(1000), new Promise(resolve => peer.addEventListener('icegatheringstatechange', () => peer.iceGatheringState === 'complete' && resolve()))])
  }
  return peer.localDescription.sdp
}

/** Test only: puts the cuttable relay in the way of what the other side sent. */
export const maybeRelay = async (relay, session, side, sdp) => relay ? (await api('/relay-sdp', { session, side, sdp })).sdp : sdp

/** Signaling through our own service instead of LiveKit. Reconnects by itself. */
export const openSignal = onMessage => {
  let socket
  let timer
  let closed = false
  const open = () => {
    socket = new WebSocket(`${base.replace('http', 'ws')}/signal?id=${me.id}&secret=${me.secret}`)
    socket.onmessage = ({ data }) => onMessage(JSON.parse(data))
    socket.onclose = ({ code }) => {
      if (code === 4401) onMessage({ type: 'refused' })
      else if (!closed) timer = setTimeout(open, 1000)
    }
  }
  open()
  return {
    send: message => socket.readyState === 1 && socket.send(JSON.stringify(message)),
    close: () => { closed = true; clearTimeout(timer); socket.close() }
  }
}
