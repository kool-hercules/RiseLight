import { checkGrant, fingerprintOf } from '../core/grant.mjs'
import { api, createPeer, events, gathered, liveKit, log, maybeRelay, me, openSignal, query, wait } from './common.mjs'

const nurseryId = query.get('nursery')
const stayInLiveKit = query.get('standby') !== 'cold'
const useSocket = query.get('signal') === 'socket'
const VIDEO = { maxBitrate: 1_700_000, maxFramerate: 15 }

// One certificate for this nursery, vouched for by the server.
const certificate = await RTCPeerConnection.generateCertificate({ name: 'ECDSA', namedCurve: 'P-256' })
const probe = new RTCPeerConnection({ certificates: [certificate] })
probe.createDataChannel('x')
const fingerprint = fingerprintOf((await probe.createOffer()).sdp)
probe.close()
const { publicKey } = await api('/direct', { fingerprint })

// --- Microphone and camera: test signals, or the real ones with ?real=1.
const context = new AudioContext({ sampleRate: 48_000 })
await context.audioWorklet.addModule(query.get('worklets') ?? 'worklets.js')
let source
let audioTrack
let videoTrack
if (query.get('real')) {
  const audio = { echoCancellation: false, noiseSuppression: false, autoGainControl: true, channelCount: 1 }
  const stream = await navigator.mediaDevices.getUserMedia({ audio, video: { width: 1280, height: 720, frameRate: { ideal: 15, max: 15 } } })
  ;[audioTrack] = stream.getAudioTracks()
  ;[videoTrack] = stream.getVideoTracks()
  source = context.createMediaStreamSource(new MediaStream([audioTrack]))
} else {
  source = new AudioWorkletNode(context, 'nursery-source', { numberOfInputs: 0, outputChannelCount: [1] })
  const output = context.createMediaStreamDestination()
  source.connect(output)
  ;[audioTrack] = output.stream.getAudioTracks()
  const canvas = document.querySelector('#picture')
  const paint = canvas.getContext('2d')
  // Grain like a dark camera picture, so the encoder has realistic work.
  const grain = paint.createImageData(320, 180)
  setInterval(() => {
    for (let i = 0; i < grain.data.length; i += 4) {
      grain.data[i] = grain.data[i + 1] = grain.data[i + 2] = 40 + Math.random() * 24
      grain.data[i + 3] = 255
    }
    for (let y = 0; y < 720; y += 180) for (let x = 0; x < 1280; x += 320) paint.putImageData(grain, x, y)
    paint.fillStyle = '#e88'
    paint.fillRect((Date.now() / 5) % 1280, 300, 120, 120)
  }, 1000 / 15)
  ;[videoTrack] = canvas.captureStream(15).getVideoTracks()
}
const meter = context.createAnalyser()
meter.fftSize = 32_768
source.connect(meter)
const samples = new Float32Array(meter.fftSize)
let frozenAt = 0
const micReport = () => {
  meter.getFloatTimeDomainData(samples)
  const level = Math.max(-160, 10 * Math.log10(samples.reduce((sum, x) => sum + x * x, 0) / samples.length))
  // A stopped audio clock would keep reporting the last, healthy level.
  const running = context.currentTime > frozenAt
  frozenAt = context.currentTime
  return { type: 'mic', level: Math.round(level), live: running && !audioTrack.muted && audioTrack.readyState === 'live' }
}

// --- Direct streams, one per phone and session.
const peers = new Map()
const drop = (session, reason) => {
  const entry = peers.get(session)
  if (!entry) return
  peers.delete(session)
  clearTimeout(entry.expiry)
  entry.peer.close()
  log('direct-closed', { device: entry.device, reason })
}
const holdUntil = (session, { expiresAt }) => {
  const entry = peers.get(session)
  clearTimeout(entry.expiry)
  // setTimeout can't hold more than 24 days; a grant is at most 12 hours.
  entry.expiry = setTimeout(() => drop(session, 'grant ended'), Math.max(0, expiresAt - Date.now()))
}

const answer = async ({ from, session, sdp, grant, video, relay }, reply) => {
  const known = peers.get(session)
  if (known) {
    if (known.answer && known.device === from) reply(known.answer)
    return
  }
  let claims
  try {
    // Before the test relay touches it: this is what the phone really sent.
    claims = await checkGrant(grant, { publicKey, nurseryId, deviceId: from, sdp })
  } catch (error) {
    log('direct-refused', { device: from, reason: error.message })
    return reply({ type: 'refused-direct', session, reason: error.message })
  }
  for (const [other, entry] of peers) if (entry.device === from && entry.video === video) drop(other, 'replaced')
  const peer = new RTCPeerConnection({ iceServers: [], bundlePolicy: 'max-bundle', certificates: [certificate] })
  const entry = { peer, device: from, video, health: null, expiry: null, answer: null }
  peers.set(session, entry)
  holdUntil(session, claims)
  peer.ondatachannel = ({ channel }) => {
    entry.health = channel
    channel.onmessage = async ({ data }) => {
      const claims = await checkGrant(JSON.parse(data).grant, { publicKey, nurseryId, deviceId: from }).catch(() => null)
      if (claims && peers.has(session)) holdUntil(session, claims)
    }
  }
  peer.onconnectionstatechange = () => ['failed', 'closed'].includes(peer.connectionState) && drop(session, peer.connectionState)
  await peer.setRemoteDescription({ type: 'offer', sdp: await maybeRelay(relay, session, 'offer', sdp) })
  for (const transceiver of peer.getTransceivers()) {
    const track = transceiver.receiver.track.kind === 'audio' ? audioTrack : videoTrack
    transceiver.direction = 'sendonly'
    await transceiver.sender.replaceTrack(track)
  }
  await peer.setLocalDescription()
  for (const sender of peer.getSenders()) {
    if (sender.track?.kind !== 'video') continue
    const parameters = sender.getParameters()
    if (parameters.encodings?.[0]) Object.assign(parameters.encodings[0], VIDEO)
    await sender.setParameters(parameters).catch(error => log('video-limit-failed', { message: error.message }))
  }
  entry.answer = { type: 'answer', session, sdp: await gathered(peer) }
  reply(entry.answer)
  log('direct-answered', { device: from, video })
}

/** Someone may have lost access: keep only the phones the server still names. */
const recheckAccess = async () => {
  try {
    const { allowed } = await api('/access')
    for (const [session, { device }] of peers) if (!allowed.includes(device)) drop(session, 'access removed')
  } catch (error) {
    // Offline: keep what was allowed. Every stream still ends with its grant.
    log('access-unknown', { message: error.message })
  }
}

const onSignal = (message, reply) => {
  log('signal', { type: message.type, from: message.from })
  if (message.type === 'offer') void answer(message, reply).catch(error => log('answer-failed', { message: error.message }))
  if (message.type === 'access-changed') void recheckAccess()
  if (message.type === 'need-livekit') { neededUntil = Date.now() + 60_000; void joinLiveKit() }
}

// --- LiveKit: always, or (cold standby) only while a phone needs it.
let room = null
let joining = null
let neededUntil = 0
const wanted = () => stayInLiveKit || Date.now() < neededUntil || room?.remoteParticipants.size > 0
const joinLiveKit = () => joining ??= (async () => {
  while (wanted() && !room) {
    try {
      const { Room, RoomEvent, Track } = await liveKit()
      const next = new Room({ dynacast: true })
      const { token, wsUrl } = await api('/token', { purpose: 'video' })
      next.on(RoomEvent.Disconnected, () => {
        if (room !== next) return
        room = null
        log('livekit-lost')
        void recheckAccess()
        void joinLiveKit()
      })
      // LiveKit keeps trying for a while before it says Disconnected; ask now.
      next.on(RoomEvent.Reconnecting, () => void recheckAccess())
      next.on(RoomEvent.DataReceived, (payload, participant, _, topic) => {
        if (topic !== 'direct' || !participant) return
        // LiveKit names the sender, from the token our server signed.
        const identity = participant.identity
        onSignal({ ...JSON.parse(new TextDecoder().decode(payload)), from: identity.split(':')[0] }, message =>
          next.localParticipant.publishData(new TextEncoder().encode(JSON.stringify(message)), { reliable: true, topic: 'direct', destinationIdentities: [identity] }))
      })
      await next.connect(wsUrl, token, { autoSubscribe: false })
      // Clones: when a room closes, LiveKit stops the tracks it was given. Sharing
      // one would silence every direct stream, still connected, at that moment.
      await next.localParticipant.publishTrack(audioTrack.clone(), { source: Track.Source.Microphone, dtx: false, stopOnMute: false })
      await next.localParticipant.publishTrack(videoTrack.clone(), { source: Track.Source.Camera, simulcast: true, videoEncoding: VIDEO })
      room = next
      log('livekit-joined')
    } catch (error) {
      log('livekit-failed', { message: error.message })
      await wait(1000)
    }
  }
})().finally(() => { joining = null })
if (stayInLiveKit) void joinLiveKit()
else setInterval(() => { if (room && !wanted()) { const old = room; room = null; void old.disconnect(); log('livekit-left') } }, 1000)

if (useSocket) {
  const signal = openSignal(message => onSignal(message, answer => signal.send({ ...answer, to: message.from })))
}

setInterval(() => {
  const report = micReport()
  const text = JSON.stringify(report)
  for (const { health } of peers.values()) if (health?.readyState === 'open') health.send(text)
  if (room?.remoteParticipants.size) void room.localParticipant.publishData(new TextEncoder().encode(text), { reliable: false, topic: 'mic' }).catch(() => undefined)
  document.querySelector('#state').textContent = `${peers.size} direct, LiveKit ${room ? 'on' : 'off'}, room level ${report.level} dBFS`
}, 1000)

window.demo = {
  events, peers, micReport,
  sound: kind => source.port.postMessage(kind),
  /** The failure the owner fears: direct stays connected but carries nothing. */
  muteDirect: async () => { for (const { peer } of peers.values()) for (const sender of peer.getSenders()) if (sender.track?.kind === 'audio') await sender.replaceTrack(null) },
  inLiveKit: () => Boolean(room)
}
log('ready', { id: me.id })
