// Phase 1 as one evening: two iPads, two phones, everything switched on.
// See lab/README.md. One run is one browser on one path, about 10 minutes.
import { chromium, webkit } from '@playwright/test'
import { build } from 'esbuild'
import { RoomServiceClient } from 'livekit-server-sdk'
import { execFileSync, spawn } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const [browserName = 'chromium', path = 'direct'] = process.argv.slice(2)
const type = { chromium, webkit }[browserName]
const SITE = process.env.SITE ?? '.output/public'
const OLD_SITE = process.env.OLD_SITE
const idle = process.env.IDLE !== 'off'
if (!type || !['direct', 'livekit', 'home'].includes(path) || !existsSync(join(SITE, 'index.html')) || (OLD_SITE && !existsSync(join(OLD_SITE, 'index.html')))) {
  console.error('Usage: [SITE=<built site>] [OLD_SITE=<older built site>] [IDLE=off] node lab/together.mjs chromium|webkit direct|livekit|home')
  process.exit(2)
}

const sleep = ms => new Promise(done => setTimeout(done, ms))
const free = () => new Promise(done => { const s = createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => done(port)) }) })
const until = async (what, seconds, test) => {
  const from = Date.now()
  for (;;) {
    if (await Promise.resolve().then(test).catch(() => false)) return Date.now() - from
    if (Date.now() - from > seconds * 1000) throw new Error(`not within ${seconds} s: ${what}`)
    await sleep(200)
  }
}
const s = ms => `${(ms / 1000).toFixed(1)} s`

// --- Everything the devices talk to -----------------------------------------
const [web, old, svc, lk, lkTcp, pw, db] = await Promise.all(Array.from({ length: 7 }, free))
const BOX = `riselight-together-${process.pid}`
const docker = (...args) => execFileSync('docker', args, { stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim()
const work = mkdtempSync(join(tmpdir(), 'riselight-together-'))
const shots = join('lab', 'results', `${browserName}-${path}${idle ? '' : '-idle-off'}`)
// Two folders deep, as scripts/lib is, which finds the migrations from where it stands.
const bundle = `lab/results/server.${process.pid}.mjs`
let service
const cleanUp = () => {
  if (service) try { process.kill(-service.pid, 'SIGKILL') } catch { /* gone */ }
  for (const name of [`${BOX}-livekit`, `${BOX}-db`, BOX]) try { docker('rm', '-fv', name) } catch { /* never started */ }
  rmSync(work, { recursive: true, force: true })
  rmSync(bundle, { force: true })
}
process.on('exit', cleanUp)
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => process.exit(130))

const LIVEKIT_SECRET = 'lab-secret-lab-secret-lab-secret-lab'
// The browsers and LiveKit share a network of their own, which no VPN of this
// computer touches. There 127.0.0.1:<port> is the same port here (forward.cjs).
docker('run', '--rm', '-d', '--init', '--name', BOX, '--memory', '3g', '--cpus', '4', '--shm-size', '1g',
  '-v', `${process.cwd()}/node_modules/playwright-core:/pw/node_modules/playwright-core:ro`, '-v', `${process.cwd()}/lab/forward.cjs:/pw/forward.cjs:ro`,
  '-p', `127.0.0.1:${pw}:${pw}`, '-p', `127.0.0.1:${lk}:${lk}`, '--add-host', 'host.docker.internal:host-gateway',
  `mcr.microsoft.com/playwright:v${(await import('playwright-core/package.json', { with: { type: 'json' } })).default.version}-noble`,
  'sh', '-c', `node /pw/forward.cjs ${web} ${old} ${svc} & exec node /pw/node_modules/playwright-core/cli.js run-server --port ${pw} --host 0.0.0.0`)
const address = docker('inspect', '-f', '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}', BOX)
// A family that isn't approved has no LiveKit: here there is none to reach.
const home = path === 'home'
if (!home) docker('run', '--rm', '-d', '--name', `${BOX}-livekit`, '--network', `container:${BOX}`, 'livekit/livekit-server:v1.14.1', '--config-body', JSON.stringify({
  port: lk, bind_addresses: ['0.0.0.0'], keys: { lab: LIVEKIT_SECRET }, logging: { level: 'error' },
  rtc: { tcp_port: lkTcp, port_range_start: 52000, port_range_end: 52400, use_external_ip: false, node_ip: address }
}))
docker('run', '--rm', '-d', '--name', `${BOX}-db`, '-e', 'POSTGRES_PASSWORD=lab', '-p', `127.0.0.1:${db}:5432`, 'postgres:16')

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
const { x, y } = publicKey.export({ format: 'jwk' })
const point = Buffer.concat([Buffer.from([4]), Buffer.from(x, 'base64url'), Buffer.from(y, 'base64url')]).toString('base64url')
service = spawn(process.execPath, ['node_modules/wrangler/bin/wrangler.js', 'dev', '--ip', '127.0.0.1', '--port', String(svc), '--inspector-port', '0', '--persist-to', work, '--var', `CONNECTION_PUBLIC_KEY:${point}`],
  { cwd: 'services/connection', detached: true, stdio: 'ignore', env: { HOME: process.env.HOME, PATH: process.env.PATH, WRANGLER_SEND_METRICS: 'false', CI: '1' } })
Object.assign(process.env, {
  DATABASE_URL: `postgres://postgres:lab@127.0.0.1:${db}/postgres`, CREDENTIAL_PEPPER: 'lab-pepper-with-enough-entropy-000',
  LIVEKIT_URL: `ws://127.0.0.1:${lk}`, LIVEKIT_API_KEY: 'lab', LIVEKIT_API_SECRET: LIVEKIT_SECRET,
  CONNECTION_SERVICE_URL: `http://127.0.0.1:${svc}`, CONNECTION_SIGNING_KEY: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64url')
})
const answers = port => () => fetch(`http://127.0.0.1:${port}`).then(() => true)
await until('database', 60, () => { docker('exec', `${BOX}-db`, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres'); return true })
if (!home) await until('LiveKit', 30, answers(lk))
await until('connection service', 60, answers(svc))
await build({ entryPoints: ['lab/server.ts'], bundle: true, platform: 'node', format: 'esm', outfile: bundle, packages: 'external', logLevel: 'error' })
const lab = await import(`${process.cwd()}/${bundle}`)
await lab.setUp()
await lab.serve(web, SITE)
if (OLD_SITE) await lab.serve(old, OLD_SITE)
const family = await lab.family(['Maya', 'Leo'], ['Mom', 'Dad', 'Old tab'])
const [maya, leo] = family.rooms
const [mom, dad, before] = family.phones
// Only approved families may use LiveKit: here another one, and with `direct` and `livekit` this one through the older list.
process.env.LIVEKIT_HOUSEHOLDS = crypto.randomUUID()
if (!home) process.env.CONNECTION_HOUSEHOLDS = family.household
if (!home) process.env.IDLE_HOUSEHOLDS = idle ? family.household : ''
if (!home) process.env.TALK_HOUSEHOLDS = family.household
if (!home) process.env.CONTROL_HOUSEHOLDS = family.household
process.env.DIRECT_HOUSEHOLDS = path === 'direct' ? family.household : ''

const rooms = new RoomServiceClient(`http://127.0.0.1:${lk}`, 'lab', LIVEKIT_SECRET, { requestTimeout: 2 })
const inLiveKit = async (room, device) => (await rooms.listParticipants(room.room).catch(() => [])).some(({ identity }) => identity.startsWith(device.deviceId))
const listed = async room => (await (await fetch(`http://127.0.0.1:${web}/nurseries`, { headers: { authorization: `Device ${mom.deviceId}.${mom.secret}` } })).json()).nurseries.find(({ id }) => id === room.id)
/** Where iPads may not leave, waits longer than they would need to and looks all the time. */
const stays = async (...pads) => {
  await until('in LiveKit', 30, async () => (await Promise.all(pads.map(room => inLiveKit(room, room.pad)))).every(Boolean))
  for (const from = Date.now(); Date.now() - from < 90_000; await sleep(1000)) for (const room of pads) if (!await inLiveKit(room, room.pad) && (await sleep(2000), !await inLiveKit(room, room.pad))) throw new Error(`${room.name} left LiveKit with idle off`)
  return 'still in LiveKit after 90 s'
}
/** An iPad without LiveKit is never said to be asleep: it is ready over its line alone. */
const asleep = async room => home ? (now => now.online === true && now.capture === 'ready')(await listed(room)) : (await listed(room)).asleep === true && !await inLiveKit(room, room.pad)

// --- The devices ------------------------------------------------------------
// Each room sends a tone of its own, so what a phone plays tells whose it is. WebKit in a
// container cuts the pretend microphone's sound, which 700 and 1400 Hz come
// through whole. 500 Hz became two lines, equally loud, and the wrong one looked like a lost room.
const TONE = { Maya: 1400, Leo: 700, voice: 1000 }
/** What a parent says into a phone. */
const VOICE = { name: 'voice' }
const inPage = ({ credential, tone, ring, fast, away = false }) => {
  if (!localStorage.getItem('riselight_riselight-monitor-credential-v1') || credential.role === 'monitor') localStorage.setItem('riselight_riselight-monitor-credential-v1', JSON.stringify(credential))
  localStorage.setItem('riselight-onboarded', '1')
  localStorage.setItem('riselight-lock-default-v2', '1')
  if (ring) localStorage.setItem('riselight-lost-sound-ring-v1', 'on')
  if (credential.role === 'monitor') {
    localStorage.setItem('nightlight-settings', JSON.stringify({ version: 2, settings: { monitorEnabled: true } }))
    localStorage.setItem('riselight-capture-v1', JSON.stringify({ allowed: true, refused: false, closedAt: 1, open: false, lasting: true }))
  }
  // Leaving LiveKit counts 5 s ticks: 5 minutes take 18 s, 15 minutes 54 s.
  if (fast) { const real = window.setInterval.bind(window); window.setInterval = (run, ms, ...rest) => real(run, ms === 5000 ? 300 : ms, ...rest) }

  const audible = media => !media.paused && !media.muted && media.volume ? media.srcObject?.getAudioTracks()[0] : undefined
  const own = window.lab = { elements: [], audible, taps: [], loudest: 0, rings: [], away, peers: [], samples: 0 }
  const wire = AudioNode.prototype.connect
  AudioNode.prototype.connect = function (to, ...rest) {
    this.labTo = to
    if (to instanceof AudioDestinationNode) { const tap = this.context.createAnalyser(); tap.fftSize = 8192; tap.smoothingTimeConstant = 0; wire.call(this, tap); own.taps.push(tap) }
    return wire.call(this, to, ...rest)
  }
  setInterval(() => {
    for (const tap of own.taps) { const wave = new Float32Array(tap.fftSize); tap.getFloatTimeDomainData(wave); if (tap.context.state === 'running') own.loudest = Math.max(own.loudest, ...wave.map(Math.abs)) }
    // Safari plays a room through its element instead.
    for (const media of document.querySelectorAll('audio, video')) {
      const track = audible(media)
      if (!track) continue
      own.loudest = 1
      if (own.elements.some(known => known.track === track)) continue
      const context = own.ear ??= new AudioContext(), tap = context.createAnalyser()
      tap.fftSize = 8192; tap.smoothingTimeConstant = 0
      context.createMediaStreamSource(new MediaStream([track])).connect(tap)
      void context.resume()
      own.elements.push({ media, track, tap })
    }
  }, 250)
  // Only the ring loops a buffer, but for the hiss that phones are sent while a parent talks.
  const [start, stop] = [AudioBufferSourceNode.prototype.start, AudioBufferSourceNode.prototype.stop]
  const sent = node => node instanceof MediaStreamAudioDestinationNode || Boolean(node.labTo && sent(node.labTo))
  AudioBufferSourceNode.prototype.start = function (...args) { if (this.loop && !sent(this)) own.rings.push(this.labRing = { from: Date.now(), to: null }); return start.apply(this, args) }
  AudioBufferSourceNode.prototype.stop = function (...args) { if (this.labRing) this.labRing.to = Date.now(); return stop.apply(this, args) }

  // Only direct streams bring a certificate of their own. Away from home their packets are lost.
  const Peer = window.RTCPeerConnection
  window.RTCPeerConnection = class extends Peer {
    constructor(config, ...rest) { super(config, ...rest); if (config?.certificates) own.peers.push(this) }
    // Without this the iPad would still reach the phone by itself.
    get localDescription() {
      const real = super.localDescription
      return real && own.away && own.peers.includes(this) ? { type: real.type, sdp: real.sdp.replace(/a=candidate:.*\r\n/g, '') } : real
    }
    setRemoteDescription(description, ...rest) {
      if (own.away && own.peers.includes(this)) description = { type: description.type, sdp: description.sdp.replace(/a=candidate:.*\r\n/g, '') }
      return super.setRemoteDescription(description, ...rest)
    }
  }
  if (!tone) return
  // The front camera's picture is in colour, the back one's is grey.
  const facing = (track, side) => {
    const [settings, clone] = [track.getSettings.bind(track), track.clone.bind(track)]
    return Object.assign(track, { getSettings: () => ({ ...settings(), facingMode: side }), clone: () => facing(clone(), side) })
  }
  const capture = async ({ video, audio }) => {
    const tracks = []
    if (video) {
      const canvas = Object.assign(document.createElement('canvas'), { width: 640, height: 360 }), brush = canvas.getContext('2d')
      const side = [video.facingMode?.exact ?? video.facingMode?.ideal ?? video.facingMode].flat()[0] === 'environment' ? 'environment' : 'user'
      setInterval(() => { brush.fillStyle = side === 'user' ? `hsl(${Date.now() / 20 % 360} 80% 50%)` : `hsl(0 0% ${40 + Date.now() / 100 % 20}%)`; brush.fillRect(0, 0, 640, 360) }, 66)
      tracks.push(...canvas.captureStream(15).getTracks().map(track => facing(track, side)))
    }
    if (audio) {
      const context = own.microphone ??= new AudioContext(), note = context.createOscillator(), out = context.createMediaStreamDestination()
      note.frequency.value = tone
      // A microphone that is on and gives nothing.
      if (!own.dead) note.connect(out)
      own.die = () => { own.dead = true; note.disconnect() }
      note.start()
      void context.resume()
      tracks.push(...out.stream.getTracks())
      own.captured = out.stream.getTracks()[0]
    }
    return new MediaStream(tracks)
  }
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: Object.assign(new EventTarget(), { getUserMedia: capture, enumerateDevices: async () => ['Front', 'Back'].map(label => ({ kind: 'videoinput', deviceId: label, groupId: label, label })), getSupportedConstraints: () => ({}) }) })
  navigator.permissions.query = async () => ({ state: 'granted' })
}
const browser = await type.connect(`ws://127.0.0.1:${pw}/`, { headers: {
  'x-playwright-browser': browserName,
  'x-playwright-launch-options': JSON.stringify({ args: browserName === 'chromium' ? ['--autoplay-policy=no-user-gesture-required', '--disable-features=WebRtcHideLocalIpsWithMdns'] : [] })
} })
/** Loudest any iPad page ever was at its speaker, also of pages closed since. */
const padSound = []
let stepNow = ''
// Still pictures: drawing the moving ones without a graphics card takes several processors.
const newContext = (width, height) => browser.newContext({ viewport: { width, height }, reducedMotion: 'reduce' })
const openPage = async (context, setup, route, port = web) => {
  const page = await context.newPage()
  await page.addInitScript(inPage, setup)
  await page.goto(`http://127.0.0.1:${port}${route}`)
  return page
}
const openPad = async (room, { port = web, context } = {}) => {
  context ??= await newContext(820, 1180)
  const page = await openPage(context, { credential: room.pad, tone: TONE[room.name], fast: true, ring: true }, '/', port)
  // A pretend microphone is Web Audio, which may need a tap. A real one doesn't.
  await page.evaluate(() => { window.lab.microphone ??= new AudioContext(); addEventListener('pointerdown', () => window.lab.microphone.resume(), { once: true, capture: true }) })
  await page.mouse.click(5, 5)
  return { room, context, page }
}
/** A page that hangs answers nothing, ever. */
const reply = (page, run) => Promise.race([page.evaluate(run), sleep(10_000).then(() => { throw new Error('this page has stopped answering: the browser hangs') })])
const noteSound = async (pad, page = pad.page) => {
  const heard = await reply(page, () => ({ page: location.pathname, loudest: +window.lab.loudest.toFixed(3), rings: window.lab.rings.length })).catch(() => null)
  padSound.push(heard && { iPad: pad.room.name, step: stepNow, ...heard })
}
const closePad = async pad => { for (const page of pad.context.pages()) await noteSound(pad, page); await pad.context.close() }
/** A parent's voice was meant to be heard: only what comes after it counts again. If the message that ends it is lost, it plays a few seconds more. */
const voiceOver = async pad => {
  const took = await until(`${pad.room.name} is silent again`, 15, async () => {
    await pad.page.evaluate(() => { window.lab.loudest = 0 })
    await sleep(1000)
    return await pad.page.evaluate(() => window.lab.loudest) <= 0.001
  }).catch(() => null)
  if (took === null || took > 3000) console.log(`      ${pad.room.name}'s iPad: ${took === null ? 'still not silent' : `silent ${s(took)}`} after "${stepNow}"`)
}
const openPhone = async (credential, port = web, more = {}) => {
  const context = await newContext(390, 844)
  const at = Date.now()
  return { credential, context, page: await openPage(context, { credential, tone: TONE.voice, ...more }, '/monitor', port), at }
}

/** For a failure: how loud each tone is at each place this page plays from. */
const listen = () => [...window.lab.taps.map(tap => ['context', tap]), ...window.lab.elements.map(({ media, track, tap }) => [window.lab.audible(media) === track ? 'element' : 'element, silent', tap])].map(([from, tap]) => {
  const bins = new Float32Array(tap.frequencyBinCount)
  tap.getFloatFrequencyData(bins)
  const near = hertz => Math.round(Math.max(...bins.subarray(...[hertz * 0.9, hertz * 1.03].map(at => Math.round(at * tap.fftSize / tap.context.sampleRate)))))
  return `${from} ${tap.context.state}: ${[700, 1000, 1400].map(hertz => `${hertz} Hz ${near(hertz)} dB`).join(', ')}`
})
/** Whether this room's tone comes out of the phone's speaker right now. */
const hears = (phone, room, above = -50) => phone.page.evaluate(([tone, above]) => [...window.lab.taps, ...window.lab.elements.filter(({ media, track }) => window.lab.audible(media) === track).map(({ tap }) => tap)].some(tap => {
  if (tap.context.state !== 'running') return false
  const bins = new Float32Array(tap.frequencyBinCount)
  tap.getFloatFrequencyData(bins)
  // Both rooms come out of one mix, so each tone is looked for by itself. WebKit in a container plays the pretend microphone a little too low.
  const at = hertz => Math.round(hertz * tap.fftSize / tap.context.sampleRate)
  const loudest = Math.max(...bins.subarray(at(tone * 0.9), at(tone * 1.03)))
  return loudest > above && loudest > Math.max(...bins) - 30
}), [TONE[room.name], above])
const text = phone => phone.page.innerText('body').then(all => all.replace(/\s+/g, ' '))
const tile = (phone, room) => phone.page.locator(`section[aria-label="${room.name}"]`)
const status = (phone, room) => tile(phone, room).locator('.room-strip__status').innerText({ timeout: 1000 })
const warning = (phone, room) => phone.page.getByTestId('room-alert').filter({ hasText: room.name }).innerText({ timeout: 500 }).catch(() => '')
// Two rooms are looked at together: the other look may have tapped it away already.
const tap = async phone => { const cover = phone.page.getByTestId('tap-to-listen'); if (await cover.isVisible().catch(() => false)) await cover.click({ timeout: 1000 }).catch(() => undefined) }
/** Live on the screen, and really heard. */
const live = (phone, room, seconds = 30) => until(`${phone.credential.displayName} hears ${room.name} and it says Live`, seconds, async () => { await tap(phone); return /^live$/i.test((await status(phone, room)).trim()) && await hears(phone, room) })
/** For a sound that should have gone on: one reading can fall into a crackle, three seconds can't. */
const stillHears = (phone, room) => until('', 3, () => hears(phone, room)).then(() => true, () => false)
/** Else a sound that is still fading out counts as the next one. */
const silent = (phone, room) => until(`${phone.credential.displayName} no longer hears ${room.name}`, 20, async () => !await hears(phone, room))
const press = (phone, name) => phone.page.getByRole('button', { name }).first().click({ timeout: 10_000 })
const onPath = (phone, room, seconds = 45) => until(`${phone.credential.displayName} gets ${room.name} ${path === 'livekit' ? 'through LiveKit' : 'directly'}`, seconds, async () => await inLiveKit(room, phone.credential) === (path === 'livekit'))
/** The ring's switch is behind the line at the foot. */
const ringSwitch = async (phone, look) => {
  await phone.page.getByTestId('ring-line').click({ timeout: 10_000 })
  const result = await look(phone.page.getByRole('switch', { name: /Ring if the sound stays gone/ }))
  await press(phone, 'Done')
  return result
}
/** Holds the button of this room, as a finger does. */
const talk = async (phone, room) => {
  const button = tile(phone, room).getByTestId('talk')
  await button.waitFor({ timeout: 20_000 })
  await button.scrollIntoViewIfNeeded()
  const { x, y, width, height } = await button.boundingBox()
  await phone.page.mouse.move(x + width / 2, y + height / 2)
  await phone.page.mouse.down()
  return button
}
const rings = phone => phone.page.evaluate(() => window.lab.rings)

// --- The evening ------------------------------------------------------------
mkdirSync(shots, { recursive: true })
const pads = {}
let one, two, failed = 0
const only = process.env.STEPS && new RegExp(process.env.STEPS)
const step = async (name, run) => {
  if (only && !only.test(name)) return
  stepNow = name
  try {
    console.log(`ok    ${name}: ${await run()}`)
  } catch (cause) {
    failed++
    console.log(`FAIL  ${name}: ${cause.message.split('\n')[0]}`)
    for (const pad of Object.values(pads)) await reply(pad.page, () => 1).catch(cause => { if (!pad.page.isClosed()) console.log(`      ${pad.room.name}'s iPad: ${cause.message.split('\n')[0]}`) })
    for (const phone of [one, two]) if (phone) console.log(`      ${phone.credential.displayName}: ${await phone.page.evaluate(listen).then(JSON.stringify, () => 'no answer')}`)
    for (const [who, page] of [['mom', one?.page], ['dad', two?.page], ['maya', pads.maya?.page], ['leo', pads.leo?.page], ['old-tab', pads.maya?.stale]]) {
      await page?.screenshot({ path: join(shots, `${name.replace(/\W+/g, '-').slice(0, 40)}-${who}.png`), timeout: 5000 }).catch(() => undefined)
    }
  }
}

await step(idle ? 'two iPads nobody watches leave LiveKit and still say Ready' : 'two iPads nobody watches say Ready and stay in LiveKit', async () => {
  pads.maya = await openPad(maya)
  pads.leo = await openPad(leo)
  const result = idle ? `after ${s(await until('both asleep', 150, async () => await asleep(maya) && await asleep(leo)))} (sped up)` : await stays(maya, leo)
  for (const pad of [pads.maya, pads.leo]) if (!/Ready/.test(await pad.page.innerText('body'))) throw new Error(`${pad.room.name} does not say Ready`)
  return result
})
await step(idle ? 'a phone opens one room, and only that iPad wakes' : 'a phone opens one room', async () => {
  one = await openPhone(mom)
  await until('Maya is heard', 30, async () => { await tap(one); return await hears(one, maya) && /\bLive\b/i.test(await text(one)) })
  const heard = Date.now() - one.at
  if (idle && !await asleep(leo)) throw new Error('Leo woke too')
  await onPath(one, maya)
  return `heard and Live after ${s(heard)}, ${path}`
})
await step(idle ? 'it shows both rooms, and the second iPad wakes' : 'it shows both rooms', async () => {
  await press(one, 'See both rooms')
  const took = Math.max(...await Promise.all([live(one, maya), live(one, leo)]))
  await Promise.all([onPath(one, maya), onPath(one, leo)])
  return `both heard after ${s(took)}, both ${path}`
})
await step('nothing rings unless it is turned on; turning it on plays the beeps once', async () => {
  await ringSwitch(one, async ring => {
    if (await ring.getAttribute('aria-checked') !== 'false') throw new Error('on by itself')
    await ring.click()
  })
  await until('one sample, over again', 5, async () => { const all = await rings(one); return all.length === 1 && all[0].to })
  return 'off at first, one sample'
})
await step('a second phone joins and takes nothing away', async () => {
  two = await openPhone(dad)
  await until('Dad has a room', 30, async () => { await tap(two); return hears(two, maya) })
  await press(two, 'See both rooms')
  const took = Math.max(...await Promise.all([live(two, maya), live(two, leo)]))
  if (!await stillHears(one, maya) || !await stillHears(one, leo)) throw new Error('Mom lost a room')
  return `Dad hears both after ${s(took)}, Mom still does`
})
if (!home) await step('two phones change one room: its light, the volume of its sound and its camera', async () => {
  const phones = [one, two]
  const controls = phone => phone.page.getByRole('region', { name: 'Controls for Maya' })
  const now = (phone, part) => controls(phone).getByTestId(`${part}-now`).innerText({ timeout: 1000 })
  const open = (phone, part) => controls(phone).getByRole('button', { name: new RegExp(`^${part} in Maya`) }).click({ timeout: 10_000 })
  const push = (phone, name) => controls(phone).getByRole('button', { name, exact: true }).click({ timeout: 10_000 })
  const both = (what, seconds, is) => until(what, seconds, async () => (await Promise.all(phones.map(is))).every(Boolean))
  const level = async phone => Number.parseInt(await now(phone, 'light'))
  await both('both phones know the light', 30, async phone => !/Checking/.test(await now(phone, 'light')))
  await open(one, 'Light')
  if (await now(one, 'light') === 'Off') await controls(one).getByRole('switch').click()
  await both('the light is on, for both', 10, async phone => await level(phone) > 0)
  const before = await level(one)
  await push(one, 'Darker')
  const lit = await both('both show it darker', 10, async phone => await level(phone) === before - 5)
  await open(two, 'Light')
  await push(two, 'Brighter')
  await both('both show it as before', 10, async phone => await level(phone) === before)
  await controls(two).getByRole('switch').click()
  await both('both show it off', 10, async phone => await now(phone, 'light') === 'Off')
  await open(two, 'Sound')
  await push(two, 'Quieter')
  await until('the volume is 45%', 10, async () => (await controls(two).getByRole('group', { name: 'Volume in the room' }).innerText()).includes('45%'))
  /** Whether the picture on this phone has colour in it, which only the front camera's does. */
  const colour = phone => tile(phone, maya).locator('video').first().evaluate(video => {
    const canvas = Object.assign(document.createElement('canvas'), { width: 1, height: 1 }), brush = canvas.getContext('2d')
    brush.drawImage(video, video.videoWidth / 2, video.videoHeight / 2, 1, 1, 0, 0, 1, 1)
    const [r, g, b] = brush.getImageData(0, 0, 1, 1).data
    return Math.max(r, g, b) - Math.min(r, g, b) > 60
  })
  await both('the front camera’s picture', 20, colour)
  const gone = { maya: 0 }
  const listening = setInterval(() => { void hears(one, maya).then(heard => { if (!heard) gone.maya++ }).catch(() => undefined) }, 250)
  await open(one, 'Camera')
  await push(one, 'Use the back camera')
  const turned = await both('the back camera’s picture', 20, async phone => await now(phone, 'camera') === 'Back' && !await colour(phone))
  await push(one, 'Use the front camera')
  await both('the front camera’s picture again', 20, async phone => await now(phone, 'camera') === 'Front' && await colour(phone))
  clearInterval(listening)
  if (gone.maya > 4) throw new Error(`the room was not heard ${gone.maya} times meanwhile`)
  await Promise.all([live(one, maya), live(two, maya), live(one, leo)])
  await Promise.all([press(one, /^Camera in Maya/), press(two, /^Sound in Maya/)])
  return `the light for both after ${s(lit)}, the other camera's picture after ${s(turned)}, and the room heard on`
})
if (!home) await step('a parent talks to one room: only that iPad plays it, and nobody is warned', async () => {
  for (const pad of [pads.maya, pads.leo]) { await noteSound(pad); if (browserName === 'webkit') await pad.page.mouse.click(5, 5) }
  const from = Date.now()
  const button = await talk(one, maya)
  try {
    await until('the button says that Maya hears it', 12, async () => /Talking/.test(await button.innerText()))
    const took = Date.now() - from
    await until("Maya's iPad plays the voice", 3, () => hears(pads.maya, VOICE))
    if (await inLiveKit(maya, { deviceId: `${mom.deviceId}:talk` }) !== (path === 'livekit')) throw new Error('talks on the other path')
    await one.page.screenshot({ path: join(shots, 'talking.png') })
    await Promise.all([silent(one, maya), silent(two, maya)])
    await until('Dad is told that somebody talks', 5, async () => /Someone else/.test(await tile(two, maya).getByTestId('talk').innerText()))
    // By the clock: nobody may talk for longer than a minute.
    while (Date.now() - from < 25_000) {
      await sleep(500)
      if (!/Talking/.test(await button.innerText())) throw new Error(`after ${s(Date.now() - from)} it says ${await button.innerText()}`)
      if (await hears(pads.leo, VOICE)) throw new Error("Leo's iPad plays it too")
      for (const phone of [one, two]) {
        const who = phone.credential.displayName
        if (!await stillHears(phone, leo)) throw new Error(`${who} lost Leo`)
        if (await hears(phone, maya)) throw new Error(`${who} hears Maya's microphone meanwhile`)
        // At full volume it would be at -19 dB. WebKit's cut tones alone give -50 dB there, with nobody talking.
        if (await hears(phone, VOICE, -40)) throw new Error(`${who} hears the voice come back`)
        if (await warning(phone, maya) || !(phone === one ? /^you’re talking$/i : /^someone’s talking$/i).test((await status(phone, maya)).trim())) throw new Error(`${who} is warned: ${await status(phone, maya)} ${await warning(phone, maya)}`)
      }
    }
    await one.page.mouse.up()
    if (await one.page.evaluate(() => window.lab.captured.readyState) !== 'ended') throw new Error('the microphone is still on')
    const let_go = Date.now()
    await until('Maya is silent again', 5, async () => !await hears(pads.maya, VOICE))
    await Promise.all([live(one, maya, 10), live(two, maya, 10)])
    return `heard after ${s(took)}, for 25 s; both hear Maya again ${s(Date.now() - let_go)} after letting go`
  } finally {
    await one.page.mouse.up()
    await voiceOver(pads.maya)
  }
})
if (!home) await step('a talk that is never let go ends after a minute, and the room is heard before the next one', async () => {
  // Right after the last talk, its seconds would count too.
  await sleep(4_000)
  const button = await talk(one, maya)
  try {
    await until('the button says that Maya hears it', 12, async () => /Talking/.test(await button.innerText()))
    const from = Date.now()
    const said = []
    await until('it ends by itself', 70, async () => {
      const now = await button.innerText()
      if (said.at(-1)?.now !== now) said.push({ now, at: Date.now() - from })
      return /Wait a moment/.test(now)
    }).catch(async cause => { throw new Error(`${cause.message.split('\n')[0]}: ${said.map(({ now, at }) => `${now.trim()} at ${s(at)}`).join(', ')}; ${await inLiveKit(maya, mom) ? 'in LiveKit' : 'direct'}`) })
    const took = Date.now() - from
    if (took < 50_000) throw new Error(`ended after ${s(took)}`)
    if (await one.page.evaluate(() => window.lab.captured.readyState) !== 'ended') throw new Error('the microphone is still on')
    await one.page.mouse.up()
    const back = Date.now()
    await Promise.all([live(one, maya, 6), live(two, maya, 6)])
    await until('Maya can be talked to again', 15, async () => /Hold to talk/.test(await button.innerText()))
    return `ended after ${s(took)}, both hear Maya again, and she can be talked to ${s(Date.now() - back)} later`
  } finally {
    await one.page.mouse.up()
    await voiceOver(pads.maya)
  }
})
if (home) await step('an iPad is reloaded while watched', async () => {
  await closePad(pads.maya)
  await silent(one, maya)
  pads.maya = await openPad(maya)
  return `both phones hear Maya again after ${s(Math.max(...await Promise.all([live(one, maya, 60), live(two, maya, 60)])))}, untouched`
})
if (home) await step('a third phone is told that two are watching already', async () => {
  const third = await openPhone(before, web, { ring: true })
  await until('it says so', 60, async () => /Two phones are already watching Maya/.test(await text(third)))
  const took = Date.now() - third.at
  await third.page.screenshot({ path: join(shots, 'two-already.png') })
  for (const phone of [one, two]) if (!await stillHears(phone, maya)) throw new Error(`${phone.credential.displayName} lost Maya`)
  await third.context.close()
  return `after ${s(took)}, and the two hear on`
})
if (home) await step('a phone leaves the Wi-Fi while it plays: told as a lost room, and back by itself', async () => {
  const gone = Date.now()
  await one.page.evaluate(() => { window.lab.away = true; for (const peer of window.lab.peers) peer.close() })
  await until('it is warned', 45, async () => /since/.test(await warning(one, maya)) && /since/.test(await warning(one, leo)))
  const warned = Date.now() - gone
  await sleep(60_000)
  if (!/since/.test(await warning(one, maya)) || /Not monitoring/.test(await text(one))) throw new Error(`a minute later it says ${await warning(one, maya)}`)
  await one.page.screenshot({ path: join(shots, 'lost-at-home.png') })
  if (!await stillHears(two, maya)) throw new Error('Dad lost Maya')
  const back = Date.now()
  await one.page.evaluate(() => { window.lab.away = false; dispatchEvent(new Event('online')) })
  await Promise.all([live(one, maya, 90), live(one, leo, 90)])
  await until('the ring stops', 15, async () => (await rings(one)).every(({ to }) => to))
  return `warned after ${s(warned)} and still a minute later, heard again ${s(Date.now() - back)} after the return`
})
if (!home) await step('an iPad is reloaded while watched, with a watching tab from before it was a nursery', async () => {
  await closePad(pads.maya)
  await silent(one, maya)
  const context = await newContext(820, 1180)
  const stale = await openPage(context, { credential: before, ring: true }, '/monitor')
  await stale.locator('.nursery-switcher__room', { hasText: 'Leo' }).click({ timeout: 20_000 })
  await until('the old tab hears Leo', 30, () => hears({ page: stale }, leo))
  pads.maya = await openPad(maya, { context })
  pads.maya.stale = stale
  const took = Math.max(...await Promise.all([live(one, maya, 60), live(two, maya, 60)]))
  if (!await stillHears({ page: stale }, leo)) throw new Error('the old tab no longer watches Leo, so the next steps prove nothing about it')
  return `both phones hear Maya again after ${s(took)}, untouched`
})
if (path === 'direct') await step('a phone leaves the Wi-Fi and comes back', async () => {
  const gone = Date.now()
  await one.page.evaluate(() => { window.lab.away = true; for (const peer of window.lab.peers) peer.close() })
  await until('through LiveKit', 40, async () => await inLiveKit(maya, mom) && await inLiveKit(leo, mom))
  await Promise.all([live(one, maya, 40), live(one, leo, 40)])
  const over = Date.now() - gone
  if (!await stillHears(two, maya)) throw new Error('Dad lost Maya')
  const back = Date.now()
  await one.page.evaluate(() => { window.lab.away = false; dispatchEvent(new Event('online')) })
  await Promise.all([onPath(one, maya, 330), onPath(one, leo, 330)])
  await Promise.all([live(one, maya), live(one, leo)])
  return `LiveKit after ${s(over)}, direct again ${s(Date.now() - back)} after the return`
})
if (path === 'direct') await step('the internet is gone: the sound goes on, and the iPads say so', async () => {
  docker('pause', `${BOX}-livekit`)
  const said = async () => { for (const pad of [pads.maya, pads.leo]) if (!/On the home Wi-Fi only/.test(await pad.page.innerText('body'))) return false; return true }
  try {
    const took = await until('both iPads say "On the home Wi-Fi only"', 60, said)
    for (let i = 0; i < 20; i++) { await sleep(500); for (const phone of [one, two]) for (const room of [maya, leo]) if (!await stillHears(phone, room)) throw new Error(`${phone.credential.displayName} lost ${room.name}`) }
    return `heard all along, said after ${s(took)}`
  } finally {
    docker('unpause', `${BOX}-livekit`)
    await until('the iPads are back', 90, async () => !await said() && await inLiveKit(maya, maya.pad) && await inLiveKit(leo, leo.pad))
  }
})
let lostAt = 0
await step('one iPad vanishes: words at 30 s, a ring at 2 minutes only where it is on', async () => {
  // Only 10 s of steady sound start the 2 minutes over, so a gap just before would count too.
  await sleep(15_000)
  const earlier = { one: (await rings(one)).length, two: (await rings(two)).length }
  await closePad(pads.leo)
  lostAt = Date.now()
  // Seen on the same mix that Maya goes on playing in: or nothing here would prove that a room is heard.
  await Promise.all([silent(one, leo), silent(two, leo)])
  const said = {}
  let rang = null
  while (!rang && Date.now() - lostAt < 140_000) {
    for (const [who, phone] of [['Mom', one], ['Dad', two]]) {
      if (!said[who] && /since/.test(await warning(phone, leo))) said[who] = Date.now() - lostAt
      if (!await stillHears(phone, maya)) throw new Error(`${who} lost Maya too`)
      // A room that plays is at about -18 dB. In WebKit, Maya's tone alone leaves up to -46 at Leo's.
      if (await hears(phone, leo, -35)) throw new Error(`${who} seems to hear Leo, whose iPad is off`)
    }
    rang = (await rings(one))[earlier.one]?.from
    await sleep(250)
  }
  const after = rang && rang - lostAt
  await one.page.screenshot({ path: join(shots, 'ringing.png') })
  if (!said.Mom || !said.Dad || [said.Mom, said.Dad].some(ms => ms < 27_000 || ms > 40_000)) throw new Error(`said after ${JSON.stringify(said)}`)
  if (!after || after < 115_000 || after > 130_000) throw new Error(`rang after ${after}`)
  await sleep(5000)
  if ((await rings(two)).length > earlier.two) throw new Error('rang on the phone where it is off')
  if (await warning(one, maya)) throw new Error('warns about Maya too')
  if (await pads.maya.stale?.evaluate(() => window.lab.rings.length)) throw new Error('the old tab on the iPad rang')
  return `said after ${s(said.Mom)} and ${s(said.Dad)}, rang after ${s(after)}, not on the other phone, not on the iPad`
})
await step('it comes back: the ring stops and the room is heard, untouched', async () => {
  pads.leo = await openPad(leo)
  const from = Date.now()
  await Promise.all([live(one, leo, 90), live(two, leo, 90)])
  const took = Date.now() - from
  await until('the ring stops', 15, async () => (await rings(one)).every(({ to }) => to))
  return `heard after ${s(took)}, silent after ${s((await rings(one)).at(-1).to - from)}`
})
await step('a phone is reloaded: both rooms, and the ring still on', async () => {
  await one.page.reload()
  const took = Math.max(...await Promise.all([live(one, maya), live(one, leo)]))
  if (await ringSwitch(one, ring => ring.getAttribute('aria-checked')) !== 'true') throw new Error('the ring is off')
  return `after ${s(took)}`
})
if (!home) await step('a microphone dies while somebody talks: that is told as soon as ever, and stays', async () => {
  if (browserName === 'webkit') await pads.leo.page.mouse.click(5, 5)
  const from = Date.now()
  let died = null
  let warned = null
  let before = ''
  let talked = 0
  let presses = 0
  try {
    // A phone at home that gets only silence soon tries its other path to the iPad,
    // which ends a talk. The parent presses again then.
    while (talked < 8_000) {
      if (Date.now() - from > 150_000) throw new Error(`talked for only ${s(talked)}, warned after ${s(warned)}`)
      await two.page.mouse.up()
      const button = await talk(two, leo)
      presses++
      let last = Date.now()
      do {
        await sleep(250)
        const at = Date.now()
        const talks = /Talking/.test(await button.innerText())
        if (talks && !died) {
          await sleep(3_000)
          if (await warning(one, leo)) throw new Error('warned about a microphone that works')
          await pads.leo.page.evaluate(() => window.lab.die())
          died = Date.now()
        } else if (died && !warned) {
          const now = await warning(one, leo)
          if (/since/.test(now)) [before, warned] = [now, at - died]
          // As long as it takes without anybody talking.
          else if (at - died > 50_000) throw new Error(`not warned ${s(at - died)} after it died`)
        } else if (warned) {
          if (await warning(one, leo) !== before) throw new Error(`the warning changed: ${await warning(one, leo)}`)
          if (/live|talking/i.test(await status(one, leo))) throw new Error(`it says ${await status(one, leo)}`)
          if (talks) talked += at - last
        }
        if (!await stillHears(one, maya)) throw new Error('Mom lost Maya')
        last = Date.now()
      } while (talked < 8_000 && /Talking|Wait…/.test(await button.innerText()))
    }
    return `warned ${s(warned)} after it died, and still all through ${s(talked)} more of talking (${presses} presses)`
  } finally {
    await two.page.mouse.up()
    await voiceOver(pads.leo)
    await closePad(pads.leo)
    pads.leo = await openPad(leo)
    await Promise.all([live(one, leo, 90), live(two, leo, 90)])
    // A talk ends when the path to the room changes, and the next step talks.
    if (path === 'direct') await onPath(two, leo, 120)
  }
})
if (!home) await step('the second phone vanishes while its parent talks, and the first hears on', async () => {
  if (browserName === 'webkit') await pads.leo.page.mouse.click(5, 5)
  await noteSound(pads.leo)
  const button = await talk(two, leo)
  await until('Leo hears it', 12, async () => /Talking/.test(await button.innerText()) && await hears(pads.leo, VOICE))
  await two.context.close()
  two = null
  await until('Leo is silent again', 12, async () => !await hears(pads.leo, VOICE))
  await live(one, leo, 10)
  await voiceOver(pads.leo)
  for (let i = 0; i < 20; i++) { await sleep(500); if (!await stillHears(one, maya) || !await stillHears(one, leo)) throw new Error('Mom lost a room') }
  return '10 s without a gap'
})
if (home) await step('a phone away from home is told where watching works: no ring, and no trying on', async () => {
  await two.context.close()
  two = await openPhone(dad, web, { away: true, ring: true })
  await until('it says so', 60, async () => /Can’t reach the iPad in Maya/.test(await text(two)))
  const took = Date.now() - two.at
  await two.page.screenshot({ path: join(shots, 'away.png') })
  const tries = await two.page.evaluate(() => window.lab.peers.length)
  for (const from = Date.now(); Date.now() - from < 150_000; await sleep(1000)) if (!/Not monitoring/.test(await text(two))) throw new Error(`after ${s(Date.now() - from)} it says ${(await text(two)).slice(0, 200)}`)
  if (await two.page.evaluate(() => window.lab.peers.length) !== tries) throw new Error('it goes on trying')
  if ((await rings(two)).length) throw new Error('it rings')
  if (!await stillHears(one, maya)) throw new Error('Mom lost Maya')
  await two.page.evaluate(() => { window.lab.away = false; dispatchEvent(new Event('online')) })
  await until('Dad hears Maya at home', 45, async () => { await tap(two); return hears(two, maya) })
  await two.context.close()
  two = null
  return `after ${s(took)} and ${tries} tries, then quiet for 2.5 minutes; heard once it is home`
})
if (OLD_SITE && !home) {
  await step('an iPad still on the older page is heard', async () => {
    await closePad(pads.leo)
    const faded = await silent(one, leo).catch(cause => cause)
    // Opened in any case: the next steps look for it.
    pads.leo = await openPad(leo, { port: old })
    if (faded instanceof Error) throw faded
    return `after ${s(await live(one, leo, 90))}`
  })
}
await step(idle ? 'nobody watches any more, and the iPad leaves LiveKit again' : 'nobody watches any more, and both iPads stay in LiveKit', async () => {
  await one.context.close()
  one = null
  if (home) return `after ${s(await until('both still Ready', 30, async () => await asleep(maya) && await asleep(leo) && /Ready/.test(await pads.maya.page.innerText('body'))))}`
  if (pads.maya.stale) { await noteSound(pads.maya, pads.maya.stale); await pads.maya.stale.close() }
  if (!idle) return stays(maya, leo)
  const took = await until('Maya asleep', 150, () => asleep(maya))
  if (OLD_SITE && !await inLiveKit(leo, leo.pad)) throw new Error('the iPad on the older page left LiveKit')
  return `after ${s(took)}${OLD_SITE ? '; the one on the older page stays' : ''}`
})
if (OLD_SITE && !home) await step(idle ? 'a phone still on the older page wakes it' : 'a phone still on the older page hears it', async () => {
  one = await openPhone(dad, old)
  await until('Maya is heard', 40, async () => { const listen = one.page.getByRole('button', { name: 'Listen', exact: true }); if (await listen.isVisible().catch(() => false)) await listen.click(); await tap(one); return hears(one, maya) })
  return `heard after ${s(Date.now() - one.at)}`
})
await step('no iPad ever made a sound', async () => {
  for (const pad of [pads.maya, pads.leo]) for (const page of pad.context.pages()) await noteSound(pad, page)
  // The old tab plays the room it watches, as any phone does; it must not ring.
  const loud = padSound.filter(one => one && (one.rings || (one.page === '/' && one.loudest > 0.001)))
  if (loud.length) throw new Error(JSON.stringify(loud))
  return `${padSound.filter(Boolean).length} iPad pages, none rang, and their speakers stayed at 0`
})
console.log(failed ? `${failed} failed; pictures in ${shots}` : `all passed (${browserName}, ${path}, idle ${idle ? 'on' : 'off'})`)
await browser.close().catch(() => undefined)
process.exit(failed ? 1 : 0)
