import { PathEvidence, SoundAlarm } from './soundRule.mjs'
import { $, connectToMac, gathered, keepAwake, route, show, wait } from './shared.mjs'

const YES_NO = ['Yes', 'No']
const STEPS = [
  { name: 'connect', title: '1. Is it working?', text: 'Wait for the green bar. Turn the volume up.',
    questions: [['See and hear', 'Do you see the iPad’s camera and hear its room?', ['Both', 'Only the picture', 'Only the sound', 'Neither']]], after: 'starts' },
  { name: 'lock', title: '2. Lock the phone', text: 'Press the side button to lock the phone. Wait about one minute and listen. Then unlock it and come back to this page.', button: 'I’ve unlocked it',
    questions: [['Sound while locked', 'While it was locked, did you hear the room?', ['The whole time', 'It stopped after a bit', 'Not at all']],
      ['Back after unlocking', 'After unlocking, did picture and sound come back by themselves?', ['Yes', 'Only after a tap', 'No']]] },
  { name: 'wifi', title: '3. Leave the Wi-Fi', text: 'Open Control Centre and turn Wi-Fi off. Wait 45 seconds, turn it on again, and come back to this page.', button: 'Wi-Fi is on again',
    questions: [['Warned', 'While Wi-Fi was off, did the page turn red and beep?', ['Both', 'Only red', 'Neither']],
      ['Back on Wi-Fi', 'Are picture and sound back?', ['Yes, by themselves', 'Only after a tap', 'No']]] },
  { name: 'walk', title: '4. Walk around', text: 'Walk around the home with the phone for four minutes. Go to the far end once. Keep this page open.', minutes: 4,
    questions: [['Breaks', 'Did the picture freeze or the sound break up?', ['No', 'Once or twice', 'Often']]] },
  { name: 'permissions', title: '5. Last questions', text: '',
    questions: [['Extra question on iPad', 'Did the iPad ask for anything besides camera and microphone?', YES_NO], ['Extra question on phone', 'Did the phone ask for any permission?', YES_NO]] }
]

export const start = async code => {
  const sound = Object.assign(document.createElement('audio'), { autoplay: true })
  sound.setAttribute('playsinline', '')
  document.body.append(sound)
  // Must happen inside the tap, before anything is awaited.
  const beeper = new AudioContext()
  void beeper.resume()
  try { navigator.audioSession.type = 'playback' } catch { /* older Safari */ }
  const tapped = performance.now()

  const mac = await connectToMac(code, 'parent', message => void onMessage(message))
  const { note } = mac
  note('parent-start', { browser: navigator.userAgent, secure: isSecureContext })
  keepAwake(note)

  const evidence = new PathEvidence()
  const alarm = new SoundAlarm()
  let live = null
  let nurseryHere = mac.hello.otherHere
  let begun = nurseryHere ? tapped : null
  let nextTry = 0
  let failures = 0

  const play = async () => {
    try { await sound.play(); $('tap').hidden = true } catch (error) { note('play-refused', { error: error.name }); $('tap').hidden = false }
  }
  $('tap').onclick = () => { note('tapped-to-hear'); void beeper.resume(); void play() }
  for (const event of ['pause', 'playing']) sound.addEventListener(event, () => note('sound-element', { event }))
  beeper.onstatechange = () => note('beeper', { state: beeper.state })

  const close = why => {
    if (!live) return
    note('closed', { why })
    live.peer.close()
    live = null
    evidence.reset()
  }
  const connect = async why => {
    close(why)
    const peer = new RTCPeerConnection({ iceServers: [], bundlePolicy: 'max-bundle' })
    const mine = live = { peer, session: crypto.randomUUID(), since: performance.now(), sound: null, picture: null, why }
    const since = () => Math.round(performance.now() - mine.since)
    peer.addTransceiver('audio', { direction: 'recvonly' })
    peer.addTransceiver('video', { direction: 'recvonly' })
    peer.onconnectionstatechange = () => note('connection', { state: peer.connectionState, ms: since() })
    peer.ontrack = ({ track, receiver }) => {
      const stream = new MediaStream([track])
      if (track.kind === 'audio') { mine.receiver = receiver; sound.srcObject = stream; return void play() }
      const picture = $('picture')
      picture.srcObject = stream
      void picture.play().catch(error => note('picture-refused', { error: error.name }))
      const seen = () => { if (live === mine && mine.picture === null) { mine.picture = since(); note('first-picture', { ms: mine.picture, why }) } }
      if (picture.requestVideoFrameCallback) picture.requestVideoFrameCallback(seen)
      else picture.addEventListener('loadeddata', seen, { once: true })
    }
    try {
      await peer.setLocalDescription()
      const sdp = await gathered(peer)
      note('offer', { ms: since(), why, addresses: (sdp.match(/^a=candidate:.*$/gm) ?? []).map(line => line.includes('.local') ? 'hidden name' : 'address').join(', ') })
      mac.wakePoll()
      await mac.send({ type: 'offer', session: mine.session, sdp })
    } catch (error) {
      note('offer-failed', { error: error.name })
      if (live === mine) close('mac unreachable')
    }
  }
  const onMessage = async message => {
    if (message.type === 'other-here') { nurseryHere = true; begun ??= performance.now(); nextTry = 0; close('iPad reopened') }
    if (message.type !== 'answer' || message.session !== live?.session || live.answered) return
    live.answered = true
    // Safari leaves addresses out of its statistics, so read them from the iPad's own offer.
    const addresses = (message.sdp.match(/^a=candidate:.*$/gm) ?? []).map(line => line.split(' ')[4])
    const kind = address => address === mac.hello.mac ? 'the Mac' : address.endsWith('.local') ? 'hidden name' : address.includes(':') ? 'IPv6'
      : address.split('.').slice(0, 3).join('.') === mac.hello.mac.split('.').slice(0, 3).join('.') ? 'this Wi-Fi' : 'another network'
    note('answer', { ms: Math.round(performance.now() - live.since), ipadIsAt: [...new Set(addresses.map(kind))].join(', ') })
    await live.peer.setRemoteDescription({ type: 'answer', sdp: message.sdp }).catch(error => note('answer-failed', { message: error.message }))
  }
  const soon = () => { if (!document.hidden) { nextTry = 0; if (!evidence.fresh(performance.now())) mac.wakePoll() } }
  document.addEventListener('visibilitychange', () => { soon(); if (!document.hidden) { void beeper.resume(); if (sound.paused) void play() } })
  addEventListener('online', () => { note('online'); soon() })
  addEventListener('offline', () => note('offline'))

  const beep = () => {
    if (beeper.state !== 'running') return note('beep-silent', { state: beeper.state })
    const tone = beeper.createOscillator()
    const level = beeper.createGain()
    tone.frequency.value = 880
    level.gain.value = 0.3
    tone.connect(level).connect(beeper.destination)
    tone.start()
    tone.stop(beeper.currentTime + 0.4)
    note('beep')
  }

  // Five times a second: did real sound arrive?
  let last = null
  let silentSince = null
  let ticked = performance.now()
  let lastLine = 0
  let lastBeep = 0
  void (async () => {
    for (;;) {
      const at = performance.now()
      const slept = at - ticked
      ticked = at
      const stats = live ? await live.peer.getStats().catch(() => null) : null
      const inbound = stats ? [...stats.values()].filter(stat => stat.type === 'inbound-rtp') : []
      const audio = inbound.find(stat => stat.kind === 'audio')
      const picture = inbound.find(stat => stat.kind === 'video')
      const totals = audio ? { packets: audio.packetsReceived, realSamples: (audio.totalSamplesReceived ?? 0) - (audio.concealedSamples ?? 0) } : null
      // The page was frozen (locked phone). Did sound keep coming meanwhile?
      if (slept > 2000) note('page-was-frozen', { ms: Math.round(slept), soundPackets: totals && last ? totals.packets - last.packets : null, expected: Math.round(slept / 20), connection: live?.peer.connectionState ?? 'none' })
      evidence.sample(at, totals)
      last = totals ?? last
      const fresh = evidence.fresh(at)
      if (fresh && live && live.sound === null) {
        live.sound = Math.round(at - live.since)
        failures = 0
        note('first-sound', { ms: live.sound, why: live.why, sinceTap: begun === null ? null : Math.round(at - begun) })
        note('route', route(stats, mac.hello.mac) ?? {})
      }
      if (begun !== null) {
        alarm.arm(begun)
        if (!fresh && silentSince === null) silentSince = evidence.lastArrival ?? at
        if (fresh && silentSince !== null) { note('silence-ended', { ms: Math.round(at - silentSince) }); silentSince = null }
        const event = alarm.update(at, { arriving: fresh, micOk: true, playing: true })
        if (event) note(event)
        if (alarm.alerting && at - lastBeep > 1500) { lastBeep = at; beep() }
      }
      if (live && at - Math.max(live.since, evidence.lastArrival ?? 0) > 4000) close('no sound for 4 s')
      if (nurseryHere && !live && at > nextTry && !document.hidden) { nextTry = at + Math.min(3000, 1000 * 2 ** failures++); void connect(begun !== null && failures > 1 ? 'again' : 'start') }
      if (fresh) show('Direct from the iPad', 'good')
      else if (alarm.alerting) show('NOT HEARING THE NURSERY', 'bad')
      else show(!nurseryHere ? 'Waiting for the iPad' : evidence.lastArrival || silentSince ? 'No sound. Trying again…' : 'Connecting…')
      if (stats && at - lastLine > 1000) {
        lastLine = at
        note('receiving', {
          ...route(stats, mac.hello.mac), fresh, paused: sound.paused, packets: audio?.packetsReceived, lost: audio?.packetsLost,
          concealed: audio?.concealedSamples, total: audio?.totalSamplesReceived, jitterMs: Math.round((audio?.jitter ?? 0) * 1000), level: audio?.audioLevel,
          bytes: inbound.reduce((sum, stat) => sum + (stat.bytesReceived ?? 0), 0), frames: picture?.framesDecoded, size: `${picture?.frameWidth}x${picture?.frameHeight}`, freezes: picture?.freezeCount
        })
      }
      await wait(200)
    }
  })()

  // The steps. Every answer is written down with the measurements.
  const card = $('card')
  const press = (title, text, buttons) => new Promise(resolve => {
    card.replaceChildren()
    card.append(Object.assign(document.createElement('h2'), { textContent: title }), Object.assign(document.createElement('p'), { textContent: text }))
    for (const [index, label] of buttons.entries()) {
      card.append(Object.assign(document.createElement('button'), { textContent: label, className: index ? 'quiet' : '', onclick: () => resolve(label) }))
    }
  })
  const steady = async ms => { while (evidence.steadyFor(performance.now()) < ms) await wait(200) }
  const run = async () => {
    for (const step of STEPS) {
      note('step', { step: step.name })
      if (step.name === 'connect') await Promise.race([press(step.title, step.text, ['It stays not green']), steady(3000)])
      else if (step.button) await press(step.title, step.text, [step.button])
      else if (step.minutes) {
        const until = performance.now() + (window.fieldWalkMs ?? step.minutes * 60_000)
        let skipped = false
        void press(step.title, step.text, ['Skip the rest of the walk']).then(() => { skipped = true })
        const left = card.appendChild(document.createElement('small'))
        while (!skipped && performance.now() < until) { const s = Math.ceil((until - performance.now()) / 1000); left.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')} left`; await wait(500) }
      }
      note('step-questions', { step: step.name })
      for (const [question, text, answers] of step.questions) note('answer-given', { step: step.name, question, answer: await press(step.title, text, answers) })
      if (step.after === 'starts') {
        card.replaceChildren(Object.assign(document.createElement('p'), { textContent: 'Measuring how fast it starts. The picture will restart three times, about 15 seconds.' }))
        for (let i = 0; i < 3; i++) { nextTry = Infinity; await connect('measured start'); await Promise.race([steady(2500), wait(10_000)]) }
        nextTry = 0
      }
    }
    note('finished')
    await mac.flush()
    if (await press('Done. Thank you!', 'The results are saved on the Mac. You can close this page on both devices.', ['Stop the test on the Mac', 'Leave it running'])
      === 'Stop the test on the Mac') {
      await mac.flush()
      await mac.call('stop').then(() => card.replaceChildren('Stopped. Close this page on both devices.'), () => card.replaceChildren('Could not reach the Mac. Please tell us.'))
      close('finished')
      await beeper.close()
      nurseryHere = false
    }
  }
  void run()
  window.field = { note, evidence, alarm, live: () => live }
}
