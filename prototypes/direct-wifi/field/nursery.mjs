import { $, connectToMac, gathered, keepAwake, route, show } from './shared.mjs'

const permission = async name => { try { return (await navigator.permissions.query({ name })).state } catch { return 'unknown' } }

export const start = async code => {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('This page may not use the camera here. Please tell us.')
  const mac = await connectToMac(code, 'nursery', message => void onMessage(message).catch(error => mac.note('failed', { message: error.message })))
  const { note } = mac
  note('nursery-start', { browser: navigator.userAgent, secure: isSecureContext, screen: `${screen.width}x${screen.height}`, touch: navigator.maxTouchPoints, camera: await permission('camera'), microphone: await permission('microphone') })
  show('Allow the camera and microphone')
  const asked = performance.now()
  let stream
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: true, channelCount: 1 },
      video: { facingMode: 'user', width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 15, max: 15 } }
    }).catch(error => {
      if (error.name !== 'OverconstrainedError') throw error
      note('camera-plain', { message: error.message })
      return navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false }, video: true })
    })
  } catch (error) {
    note('camera-refused', { error: error.name, message: error.message })
    await mac.flush()
    throw error
  }
  const [audio] = stream.getAudioTracks()
  const [video] = stream.getVideoTracks()
  const { width, height, frameRate } = video.getSettings()
  note('camera-on', { ms: Math.round(performance.now() - asked), width, height, frameRate })
  for (const track of [audio, video]) for (const event of ['mute', 'unmute', 'ended']) track.addEventListener(event, () => note('track', { kind: track.kind, event }))
  $('picture').srcObject = stream
  keepAwake(note)
  $('card').innerHTML = '<h2>The iPad is ready</h2><p>Leave this page open and the iPad unlocked and plugged in. Put it where there is some sound, like a radio.</p><p>Now use the phone.</p>'
  show('Ready. Waiting for the phone')

  let live = null
  const onMessage = async message => {
    if (message.type === 'close' && live?.session === message.session) { live.peer.close(); live = null }
    if (message.type !== 'offer') return
    live?.peer.close()
    const peer = new RTCPeerConnection({ iceServers: [], bundlePolicy: 'max-bundle' })
    live = { peer, session: message.session }
    const mine = live
    const from = performance.now()
    peer.onconnectionstatechange = () => {
      note('connection', { state: peer.connectionState, ms: Math.round(performance.now() - from) })
      if (live === mine) show(peer.connectionState === 'connected' ? 'Sending to the phone' : `Phone: ${peer.connectionState}`, peer.connectionState === 'connected' ? 'good' : '')
    }
    await peer.setRemoteDescription({ type: 'offer', sdp: message.sdp })
    for (const transceiver of peer.getTransceivers()) {
      transceiver.direction = 'sendonly'
      await transceiver.sender.replaceTrack(transceiver.receiver.track.kind === 'audio' ? audio : video)
    }
    await peer.setLocalDescription()
    for (const sender of peer.getSenders()) {
      if (sender.track?.kind !== 'video') continue
      const parameters = sender.getParameters()
      if (parameters.encodings?.[0]) Object.assign(parameters.encodings[0], { maxBitrate: 1_700_000, maxFramerate: 15 })
      await sender.setParameters(parameters).catch(error => note('video-limit-failed', { message: error.message }))
    }
    const sdp = await gathered(peer)
    note('answer', { ms: Math.round(performance.now() - from), addresses: (sdp.match(/^a=candidate:.*$/gm) ?? []).map(line => line.includes('.local') ? 'hidden name' : 'address').join(', ') })
    await mac.send({ type: 'answer', session: message.session, sdp })
  }

  // What left the iPad, and when the phone last confirmed receiving it: this
  // keeps counting while the phone is locked and its own page is frozen.
  setInterval(async () => {
    if (!live) return
    const stats = await live.peer.getStats().catch(() => null)
    if (!stats) return
    const line = { state: live.peer.connectionState, ...route(stats, mac.hello.mac) }
    for (const stat of stats.values()) {
      if (stat.type === 'outbound-rtp') Object.assign(line, { [`${stat.kind}Sent`]: stat.packetsSent }, stat.kind === 'video' ? { fps: stat.framesPerSecond, size: `${stat.frameWidth}x${stat.frameHeight}`, limitedBy: stat.qualityLimitationReason } : {})
      if (stat.type === 'remote-inbound-rtp' && stat.kind === 'audio') line.confirmedAt = Math.round(stat.timestamp)
      if (stat.type === 'media-source' && stat.kind === 'audio') line.level = stat.audioLevel
    }
    note('sending', line)
  }, 1000)
  window.field = { note, cut: () => live?.peer.close(), live: () => live }
}
