import { fingerprintOf } from '../core/grant.mjs'
import { MicTruth, PathChooser, PathEvidence, SoundAlarm } from '../core/soundRule.mjs'
import { api, createPeer, events, gathered, liveKit, log, maybeRelay, me, now, openSignal, query, wait } from './common.mjs'

// standby: what LiveKit does while direct plays.
//   hot   connected and receiving sound, not played
//   warm  connected, receiving nothing
//   cold  neither side connected; joined only when direct fails
const standby = query.get('standby') ?? 'hot'
const video = query.get('video') === '1'
const relay = query.get('relay') === '1'
const useSocket = query.get('signal') === 'socket'
const directOff = query.get('direct') === '0'
const started = Date.now()

const context = new AudioContext({ sampleRate: 48_000 })
await context.audioWorklet.addModule('worklets.js')
const listener = new AudioWorkletNode(context, 'listener', { channelCount: 1, channelCountMode: 'explicit' })
listener.connect(context.destination)
const heard = []
listener.port.onmessage = ({ data }) => { heard.push(data); if (heard.length > 40_000) heard.shift() }

const makePath = name => {
  const gain = context.createGain()
  gain.gain.value = 0
  gain.connect(listener)
  return { name, gain, evidence: new PathEvidence(), mic: new MicTruth(), source: null, receiver: null, element: null, videoTrack: null }
}
const paths = { direct: makePath('direct'), livekit: makePath('livekit') }
const chooser = new PathChooser({ hold: Number(query.get('hold') ?? 5000) })
const alarm = new SoundAlarm()
alarm.arm(now())

const setAudio = (path, track, receiver) => {
  path.source?.disconnect()
  path.source = null
  path.receiver = receiver
  path.evidence.reset()
  if (!track) return
  const stream = new MediaStream([track])
  // Chrome only feeds a remote stream to Web Audio while an element plays it.
  path.element ??= Object.assign(new Audio(), { muted: true })
  path.element.srcObject = stream
  void path.element.play().catch(() => undefined)
  path.source = context.createMediaStreamSource(stream)
  path.source.connect(path.gain)
}
const showVideo = () => {
  const track = paths[chooser.active]?.videoTrack
  const element = document.querySelector('#picture')
  if (track && element.srcObject?.getVideoTracks()[0] !== track) element.srcObject = new MediaStream([track])
}

// --- LiveKit
let stopped = false
let room = null
let joining = null
const directWorks = () => chooser.active === 'direct' && paths.direct.evidence.fresh(now())
const wantLiveKit = () => !stopped && (standby !== 'cold' || !directWorks())
const joinLiveKit = () => joining ??= (async () => {
  while (!room && wantLiveKit()) {
    try {
      const { Room, RoomEvent } = await liveKit()
      const next = new Room({ adaptiveStream: false })
      const { token, wsUrl } = await api('/token')
      next.on(RoomEvent.TrackSubscribed, track => {
        if (track.kind === 'audio') { setAudio(paths.livekit, track.mediaStreamTrack, track.receiver); log('livekit-audio') }
        else { paths.livekit.videoTrack = track.mediaStreamTrack; showVideo() }
      })
      next.on(RoomEvent.TrackUnsubscribed, track => { if (track.kind === 'audio') setAudio(paths.livekit, null, null); else paths.livekit.videoTrack = null })
      next.on(RoomEvent.TrackPublished, subscribe)
      next.on(RoomEvent.ParticipantConnected, () => { if (!useSocket) void connectDirect() })
      next.on(RoomEvent.DataReceived, (payload, participant, _, topic) => {
        const message = JSON.parse(new TextDecoder().decode(payload))
        if (topic === 'mic') paths.livekit.mic.beat(now(), message)
        if (topic === 'direct') void onSignal(message)
      })
      next.on(RoomEvent.Disconnected, () => { if (room === next) { room = null; setAudio(paths.livekit, null, null); log('livekit-lost'); void joinLiveKit() } })
      await next.connect(wsUrl, token, { autoSubscribe: false })
      room = next
      log('livekit-joined')
      subscribe()
      if (!useSocket && room.remoteParticipants.size) void connectDirect()
    } catch (error) {
      log('livekit-failed', { message: error.message })
      if (error.status === 401) return stop('access removed')
      await wait(1000)
    }
  }
})().finally(() => { joining = null })
const subscribe = () => {
  if (!room) return
  const playing = !directWorks()
  for (const participant of room.remoteParticipants.values()) {
    for (const publication of participant.trackPublications.values()) {
      publication.setSubscribed(publication.kind === 'audio' ? playing || standby === 'hot' : playing && video)
    }
  }
}

// --- Direct
let direct = null
let retry = 1000
let signal = null
const send = message => {
  if (useSocket) return signal.send(message)
  const nursery = [...room?.remoteParticipants.values() ?? []].find(p => JSON.parse(p.metadata || '{}').role === 'nursery')
  if (!nursery) return false
  return room.localParticipant.publishData(new TextEncoder().encode(JSON.stringify(message)), { reliable: true, topic: 'direct', destinationIdentities: [nursery.identity] })
}
const closeDirect = reason => {
  if (!direct) return
  direct.peer.close()
  direct = null
  paths.direct.videoTrack = null
  setAudio(paths.direct, null, null)
  log('direct-closed', { reason })
}
const connectDirect = async () => {
  if (direct || stopped || directOff) return
  const session = crypto.randomUUID()
  const peer = await createPeer()
  if (direct || stopped) return peer.close()
  const mine = direct = { session, peer, since: now(), fingerprint: null }
  const health = peer.createDataChannel('health')
  health.onmessage = ({ data }) => paths.direct.mic.beat(now(), JSON.parse(data))
  mine.health = health
  peer.addTransceiver('audio', { direction: 'recvonly' })
  if (video) peer.addTransceiver('video', { direction: 'recvonly' })
  peer.ontrack = ({ track, receiver }) => {
    if (track.kind === 'audio') setAudio(paths.direct, track, receiver)
    else { paths.direct.videoTrack = track; showVideo() }
  }
  // Only logged, to compare with when the sound really stopped.
  peer.oniceconnectionstatechange = () => log('direct-state', { state: peer.iceConnectionState })
  await peer.setLocalDescription()
  const sdp = await gathered(peer)
  try {
    const { grant, nurseryFingerprint } = await api('/direct', { fingerprint: fingerprintOf(sdp) })
    mine.fingerprint = nurseryFingerprint
    log('direct-offer', { bytes: sdp.length })
    // LiveKit can drop a message sent just after joining, so repeat it until
    // answered. The nursery answers one session once and repeats its answer.
    for (let tries = 0; tries < 5 && direct === mine && !peer.remoteDescription; tries++) {
      await send({ type: 'offer', session, sdp, grant: window.demo?.badGrant ?? grant, video, relay })
      log('direct-sent', { tries })
      await wait(500)
    }
  } catch (error) {
    if (error.status === 401) return stop('access removed')
    log('direct-failed', { message: error.message })
  }
}
const onSignal = async message => {
  if (message.type === 'presence' && message.nursery) void connectDirect()
  if (message.type === 'refused') stop('access removed')
  if (message.type === 'refused-direct' && message.session === direct?.session) { log('direct-refused', { reason: message.reason }); closeDirect('refused') }
  if (message.type !== 'answer' || message.session !== direct?.session) return
  if (fingerprintOf(message.sdp) !== direct.fingerprint) return closeDirect('not our nursery')
  const { peer, session } = direct
  if (direct.answered) return
  direct.answered = true
  await peer.setRemoteDescription({ type: 'answer', sdp: await maybeRelay(relay, session, 'answer', message.sdp) })
}
const stop = reason => {
  stopped = true
  closeDirect(reason)
  const old = room
  room = null
  void old?.disconnect()
  signal?.close()
  log('stopped', { reason })
}
/** A fresh grant well before the old one ends, over the stream itself. */
setInterval(async () => {
  if (direct?.health?.readyState !== 'open') return
  const { grant } = await api('/direct', { fingerprint: fingerprintOf(direct.peer.localDescription.sdp) }).catch(() => ({}))
  if (grant && direct?.health?.readyState === 'open') direct.health.send(JSON.stringify({ grant }))
}, 10 * 60_000)

// --- Ten times a second: look for real sound on both paths, choose, judge.
const totals = async receiver => {
  if (!receiver) return null
  for (const stat of (await receiver.getStats()).values()) {
    if (stat.type === 'inbound-rtp') return { packets: stat.packetsReceived, realSamples: (stat.totalSamplesReceived ?? 0) - (stat.concealedSamples ?? 0) }
  }
  return null
}
const first = {}
let leaveAt = null
let clock = 0
const tick = async () => {
  const [d, l] = await Promise.all([totals(paths.direct.receiver), totals(paths.livekit.receiver)])
  const at = now()
  paths.direct.evidence.sample(at, d)
  paths.livekit.evidence.sample(at, l)
  for (const path of Object.values(paths)) {
    if (!first[path.name] && path.evidence.fresh(at)) { first[path.name] = Date.now() - started; log('first-sound', { path: path.name, ms: first[path.name] }) }
  }
  const change = chooser.update(at, paths.direct.evidence, paths.livekit.evidence)
  if (change) {
    log('path', change)
    for (const path of Object.values(paths)) path.gain.gain.setTargetAtTime(path.name === change.to ? 1 : 0, context.currentTime, 0.004)
    showVideo()
    // LiveKit goes quiet only after direct has carried on for a moment.
    leaveAt = change.to === 'direct' ? at + 1000 : null
    if (change.to !== 'direct') subscribe()
  }
  if (leaveAt && at > leaveAt) {
    leaveAt = null
    if (standby === 'cold') { const old = room; room = null; void old?.disconnect() } else subscribe()
  }
  // Direct has stopped and nothing else is ready yet: get LiveKit going now.
  if (chooser.active === 'direct' && !paths.direct.evidence.fresh(at)) needLiveKit()
  // Connected or not, a direct stream without sound is replaced.
  if (direct && at - Math.max(direct.since, paths.direct.evidence.lastArrival ?? 0) > 4000) {
    closeDirect('no sound')
    setTimeout(connectDirect, retry)
    retry = Math.min(60_000, retry * 2)
  }
  if (paths.direct.evidence.steadyFor(at) > 60_000) retry = 1000
  const playing = context.state === 'running' && context.currentTime > clock
  clock = context.currentTime
  const active = paths[chooser.active]
  const event = alarm.update(at, { arriving: Boolean(active?.evidence.fresh(at)), micOk: active?.mic.ok(at) ?? false, playing })
  if (event) log(event)
  document.querySelector('#state').textContent = `Playing: ${chooser.active ?? 'nothing yet'}${alarm.alerting ? '. ALARM: no sound from the nursery' : ''}`
}
let asked = 0
const needLiveKit = () => {
  if (stopped) return
  if (standby === 'cold') {
    if (now() - asked > 1000) { asked = now(); send({ type: 'need-livekit' }); log('livekit-needed') }
    void joinLiveKit()
  } else {
    subscribe()
  }
}
window.demo = { events, heard, paths, chooser, alarm, first, session: () => direct?.session, state: () => direct?.peer.iceConnectionState, peer: () => direct?.peer, room: () => room, sendRaw: message => send(message) }
if (useSocket) signal = openSignal(onSignal)
if (standby !== 'cold') void joinLiveKit()
else setTimeout(() => { if (chooser.active !== 'direct') needLiveKit() }, 2500)
for (;;) { const at = now(); await tick(); await wait(Math.max(0, 100 - (now() - at))) }
