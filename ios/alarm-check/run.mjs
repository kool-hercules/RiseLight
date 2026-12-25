// Checks the parent's drop alarm in a simulator, with the real app, a throwaway
// local LiveKit server and a made-up nursery. Nothing leaves this Mac.
//   node ios/alarm-check/run.mjs <App.app> <check> [minutes]
// Needs `brew install livekit`. See "Checking the alarm" in CAPACITOR.md.
import { execFileSync, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from '@playwright/test'
import { AccessToken } from 'livekit-server-sdk'

const [app, check = 'no-packets', minutes = '30'] = process.argv.slice(2)
const HERE = import.meta.dirname
const BUNDLE = 'com.riselight.app'
const PORT = Number(process.env.PORT ?? 18100)
const SIMULATOR = process.env.SIMULATOR ?? 'alarm-check'
const LIVE = -50 // dBFS RMS: a room with somebody in it
const QUIET = -88 // an iPad's own noise in a silent room, without automatic gain
const ROOMS = { first: '00000000-0000-4000-8000-000000000001', second: '00000000-0000-4000-8000-000000000002' }

/** Seconds to wait for an alarm that should have come. */
const GIVE_UP = Number(process.env.GIVE_UP ?? 90)

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const seconds = ms => `${(ms / 1000).toFixed(1)} s`
const began = Date.now()
const log = (...parts) => console.log(`[${check}] ${seconds(Date.now() - began).padStart(8)}`, ...parts)
const simctl = (...args) => execFileSync('xcrun', ['simctl', ...args], { encoding: 'utf8' }).trim()
const cleanup = []

// LiveKit, on the LAN address: WebRTC doesn't offer loopback. UDP only, because
// the shim can't pick audio out of a TCP stream to lose it.
const host = process.env.HOST ?? Object.entries(networkInterfaces()).filter(([name]) => name.startsWith('en'))
  .flatMap(([, list]) => list).find(({ family, internal }) => family === 'IPv4' && !internal)?.address ?? '127.0.0.1'
const secret = randomBytes(32).toString('hex')
const liveKit = spawn('livekit-server', ['--bind', '0.0.0.0', '--node-ip', host, '--config-body', JSON.stringify({
  port: PORT + 1, keys: { check: secret }, rtc: { tcp_port: 0, udp_port: PORT + 2, use_external_ip: false }, logging: { level: 'error' }
})], { stdio: ['ignore', 'ignore', 'inherit'] })
cleanup.push(() => { liveKit.kill('SIGCONT'); liveKit.kill('SIGKILL') })
const wsUrl = `ws://${host}:${PORT + 1}`
const tokenFor = (room, identity, role) => {
  const token = new AccessToken('check', secret, { identity, metadata: JSON.stringify({ role }) })
  token.addGrant({ roomJoin: true, room, canPublish: role === 'monitor', canSubscribe: role !== 'monitor' })
  return token.toJwt()
}

// Stand-in for our API, and the line to the parent page.
const statuses = []
const commands = []
let removed = null
let joins = 0
const server = createServer(async (request, response) => {
  response.setHeader('access-control-allow-origin', '*')
  let body = ''
  for await (const chunk of request) body += chunk
  const json = (value, status = 200) => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(value)) }
  const file = (path, type) => { response.writeHead(200, { 'content-type': type }); response.end(readFileSync(path)) }
  switch (request.url) {
    case '/nursery': return file(join(HERE, 'nursery.html'), 'text/html')
    case '/livekit-client.mjs': return file(join(HERE, '../../node_modules/livekit-client/dist/livekit-client.esm.mjs'), 'text/javascript')
    case '/status': statuses.push({ at: Date.now(), ...JSON.parse(body) }); return json({})
    case '/commands': return json(commands.splice(0))
    case '/media-token': {
      joins++
      const id = JSON.parse(body || '{}').nurseryId ?? ROOMS.first
      if (id === removed) return json({ reason: 'nursery_removed', nurseryName: 'Second room' }, 410)
      const name = id === ROOMS.first ? 'First room' : 'Second room'
      return json({ token: await tokenFor(id, 'phone:audio', 'owner'), wsUrl, nursery: { id, displayName: name }, nurseryCount: 2 })
    }
    default: response.writeHead(404); response.end()
  }
}).listen(PORT)
cleanup.push(() => server.close())

const browser = await chromium.launch({ channel: 'chromium', args: [
  '--autoplay-policy=no-user-gesture-required', '--mute-audio', '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
  ...(process.env.CAPTURE ? ['--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${process.env.CAPTURE}`] : [])
] })
cleanup.push(() => browser.close())
const openNursery = async (room, { dtx = false, level = LIVE, capture = false } = {}) => {
  const context = await browser.newContext({ permissions: ['microphone', 'camera'] })
  const page = await context.newPage()
  page.on('pageerror', error => log('nursery page:', error.message))
  await page.goto(`http://localhost:${PORT}/nursery`)
  await page.waitForFunction(() => window.nursery)
  await page.evaluate(options => window.nursery.start(options), { url: wsUrl, token: await tokenFor(room, `${room}:nursery`, 'monitor'), dtx, capture })
  const call = (method, ...args) => page.evaluate(([name, values]) => window.nursery[name](...values), [method, args])
  if (!capture) await call('setLevel', level)
  return { call }
}

// The real app with a test page for its web view, in a simulator of its own.
const prepareApp = () => {
  const copy = join(mkdtempSync(join(tmpdir(), 'alarm-check-')), 'App.app')
  cleanup.push(() => rmSync(join(copy, '..'), { recursive: true }))
  cpSync(app, copy, { recursive: true })
  writeFileSync(join(copy, 'public/index.html'), readFileSync(join(HERE, 'parent.html'), 'utf8').replace('SERVER', `http://localhost:${PORT}`))
  execFileSync('plutil', ['-replace', 'NSAppTransportSecurity', '-json', '{"NSAllowsLocalNetworking":true}', join(copy, 'Info.plist')])
  const devices = Object.values(JSON.parse(simctl('list', 'devices', '-j')).devices).flat()
  const found = devices.find(device => device.name === SIMULATOR)
  const id = found?.udid ?? simctl('create', SIMULATOR, 'iPhone 17')
  if (found?.state !== 'Booted') simctl('boot', id)
  simctl('bootstatus', id)
  // Rooms this phone has heard before must not carry over between checks.
  try { simctl('uninstall', id, BUNDLE) } catch {}
  simctl('install', id, copy)
  return id
}
const device = prepareApp()
const shim = join(mkdtempSync(join(tmpdir(), 'alarm-check-')), 'shim.dylib')
cleanup.push(() => rmSync(join(shim, '..'), { recursive: true }))
execFileSync('xcrun', ['--sdk', 'iphonesimulator', 'clang', '-target', `${process.arch === 'arm64' ? 'arm64' : 'x86_64'}-apple-ios15.0-simulator`, '-dynamiclib', '-fobjc-arc', '-framework', 'Foundation', '-framework', 'AVFAudio', join(HERE, 'shim.m'), '-o', shim])
const dropFlag = join(shim, '../drop')
/** Loses the audio packets on their way into the phone; everything stays connected. */
const losePackets = lose => lose ? writeFileSync(dropFlag, '') : rmSync(dropFlag, { force: true })
/** Loses everything the phone receives over UDP, like a network outage that spares signaling. */
const cutNetwork = cut => cut ? writeFileSync(`${dropFlag}-udp`, '') : rmSync(`${dropFlag}-udp`, { force: true })
/** Tells the app that a phone call began or ended. */
const phoneCall = on => on ? writeFileSync(`${dropFlag}-call`, '') : rmSync(`${dropFlag}-call`, { force: true })
const launch = () => execFileSync('xcrun', ['simctl', 'launch', device, BUNDLE], { env: { ...process.env, SIMCTL_CHILD_DYLD_INSERT_LIBRARIES: shim, SIMCTL_CHILD_ALARM_CHECK_DROP: dropFlag } })
cleanup.push(() => { try { simctl('terminate', device, BUNDLE) } catch {} })
const command = (method, options) => { commands.push({ method, options }) }
const start = (nurseryId, nurseryName) => command('start', { apiBase: `http://localhost:${PORT}`, deviceId: 'phone', secret: 'secret', nurseryId, nurseryName, muted: true })
const latest = () => statuses.at(-1)
const until = async (test, timeout) => {
  const from = Date.now()
  for (; Date.now() - from < timeout; await wait(50)) if (latest() && test(latest())) return latest().at
  return null
}
const results = []
// Leave no LiveKit server behind on the port when interrupted.
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, async () => { for (const undo of cleanup.reverse()) await undo(); process.exit(1) })
const expect = (what, ok, detail = '') => { results.push(ok); log(ok ? 'PASS' : 'FAIL', what, detail) }
const hearing = async (what = 'hears the nursery') => {
  const at = await until(status => status.nurseryPresent && !status.alerting, 120_000)
  if (at === null) throw new Error(`never ${what}`)
  expect(what, true)
}
const screenshot = name => simctl('io', device, 'screenshot', join(process.env.SHOTS ?? tmpdir(), `alarm-${check}-${name}.png`))
/** The alarm goes off `min` to `max` seconds after `from`. */
const alarms = async (what, from, min, max) => {
  const at = await until(status => status.alerting, GIVE_UP * 1000)
  const took = at === null ? null : (at - from) / 1000
  expect(`${what}: alarm in ${min} to ${max} s`, took !== null && took >= min && took <= max, took === null ? `none after ${GIVE_UP} s, status ${JSON.stringify(latest())}` : `after ${took.toFixed(1)} s`)
  if (at !== null) screenshot('alarm')
}
const quiet = async (what, ms) => {
  const from = statuses.length
  await wait(ms)
  const seen = statuses.slice(from)
  expect(`${what}: no alarm in ${seconds(ms)}`, !latest().alerting && !seen.some(status => status.alerting), `(${seen.filter(s => !s.nurseryPresent).length} moments not heard)`)
}
const clears = async (what, from) => {
  const at = await until(status => !status.alerting && status.nurseryPresent, 20_000)
  expect(`${what}: alarm clears`, at !== null, at === null ? '' : `after ${seconds(at - from)}`)
}

const CHECKS = {
  async 'no-packets'() {
    await openNursery(ROOMS.first)
    start()
    await hearing()
    await wait(10_000)
    losePackets(true)
    const stopped = Date.now()
    log('no audio packets reach the phone; still connected, subscribed and unmuted')
    await alarms('no packets', stopped, 28, 38)
    log('phone says', JSON.stringify(latest()))
    losePackets(false)
    await clears('packets again', Date.now())
  },
  // The nursery stops sending instead. LiveKit's client notices after about
  // 20 s and republishes, which here doesn't help.
  async 'nursery-stops'() {
    const nursery = await openNursery(ROOMS.first)
    start()
    await hearing()
    await wait(10_000)
    await nursery.call('setSending', false)
    const joined = joins
    await alarms('the nursery sends no packets', Date.now(), 28, 38)
    await wait(90_000)
    // The phone can't tell this from a stream that got stuck, so it does try.
    expect('alarm goes on, without a rejoin loop', latest().alerting && joins - joined <= 3, `(${joins - joined} rejoins in 2 minutes)`)
    await nursery.call('setSending', true)
    await clears('the nursery sends again', Date.now())
  },
  async 'dead-microphone'() {
    const nursery = await openNursery(ROOMS.first, { dtx: Boolean(process.env.DTX) })
    start()
    await hearing()
    await wait(10_000)
    await nursery.call('setLevel', null)
    const died = Date.now()
    const before = await nursery.call('stats')
    log('microphone sends zeros')
    await alarms('dead microphone', died, 36, 48)
    const after = await nursery.call('stats')
    log('packets sent meanwhile:', after.packets - before.packets)
    await nursery.call('setLevel', QUIET)
    await clears('microphone back in a silent room', Date.now())
  },
  // The nursery sent zeros from the start, so this phone never heard it.
  async 'dead-from-start'() {
    await openNursery(ROOMS.first, { level: null })
    start()
    await until(status => status.state === 'connected', 60_000)
    await alarms('dead from the start', Date.now(), 25, 48)
  },
  // DTX=1: a nursery from before 2026-12-22. It cries first, because that is
  // what makes DTX take the quiet that follows for silence.
  async quiet() {
    const nursery = await openNursery(ROOMS.first, { dtx: Boolean(process.env.DTX), level: -20 })
    start()
    await hearing()
    await wait(5000)
    await nursery.call('setLevel', QUIET)
    const total = Number(minutes) * 60_000
    const before = await nursery.call('stats')
    await quiet('silent room, app open', total / 2)
    simctl('launch', device, 'com.apple.Preferences')
    log('app in the background')
    const hidden = Date.now()
    await wait(total / 2)
    launch()
    await wait(3000)
    expect(`silent room, app in the background: no alarm in ${seconds(Date.now() - hidden)}`, latest().nurseryPresent && !latest().alerting && !alarmLog(), alarmLog())
    const after = await nursery.call('stats')
    log('packets a second from the nursery:', ((after.packets - before.packets) / (total / 1000)).toFixed(1))
    losePackets(true)
    await alarms('and the alarm still works', Date.now(), 28, 38)
  },
  async hiccups() {
    await openNursery(ROOMS.first, { level: QUIET })
    start()
    await hearing()
    for (const pause of [2, 5, 10, 20]) {
      losePackets(true)
      log(`no packets for ${pause} s`)
      const from = statuses.length
      await wait(pause * 1000)
      losePackets(false)
      await wait(8000)
      expect(`${pause} s without packets: no alarm, heard again`, latest().nurseryPresent && !statuses.slice(from).some(status => status.alerting))
    }
    // Many gaps in a row are a broken connection, which `broken-sound` checks.
    await wait(60_000)
    for (const pause of [3, 8, 15]) {
      liveKit.kill('SIGSTOP')
      log(`network frozen for ${pause} s`)
      const from = statuses.length
      await wait(pause * 1000)
      liveKit.kill('SIGCONT')
      const back = await until(status => status.nurseryPresent, 25_000)
      expect(`${pause} s frozen network: no alarm, heard again`, back !== null && !statuses.slice(from).some(status => status.alerting))
      await wait(5000)
    }
    await wait(60_000)
    // Rejoining after 10 s must not make a gap that would have passed worse.
    for (const pause of [12, 20]) {
      cutNetwork(true)
      log(`no network for ${pause} s`)
      const from = statuses.length
      await wait(pause * 1000)
      cutNetwork(false)
      const back = await until(status => status.nurseryPresent, 25_000)
      await wait(8000)
      expect(`${pause} s without network: no alarm, heard again`, back !== null && latest().nurseryPresent && !statuses.slice(from).some(status => status.alerting))
      await wait(40_000)
    }
  },
  // The network goes away and comes back. WebRTC then often reports a healthy
  // connection on which nothing arrives, so the app has to rejoin. DTX=1 too.
  async outage() {
    await openNursery(ROOMS.first, { dtx: Boolean(process.env.DTX), level: LIVE })
    start()
    await hearing()
    for (const cut of [45, 45, 150]) {
      await wait(15_000)
      const from = Date.now()
      const joined = joins
      cutNetwork(true)
      log(`no network for ${cut} s`)
      await alarms(`${cut} s outage`, from, 28, 38)
      await wait(cut * 1000 - (Date.now() - from))
      expect(`${cut} s outage: alarm on until the end`, latest().alerting)
      cutNetwork(false)
      const back = Date.now()
      const at = await until(status => status.nurseryPresent && !status.alerting, 90_000)
      expect(`${cut} s outage: sound returns by itself`, at !== null, at === null ? JSON.stringify(latest()) : `after ${seconds(at - back)}, ${joins - joined} rejoins`)
      if (at === null) return
    }
  },
  async 'broken-sound'() {
    await openNursery(ROOMS.first)
    start()
    await hearing()
    await wait(10_000)
    const from = Date.now()
    let first = null
    while (Date.now() - from < 180_000) {
      losePackets(true)
      await wait(27_000)
      losePackets(false)
      await wait(1500)
      first ??= statuses.find(status => status.at > from && status.alerting)?.at ?? null
    }
    expect('27 s lost, 1.5 s heard, for 3 minutes: alarm within 90 s', first !== null && first - from <= 90_000, first === null ? 'none' : `after ${seconds(first - from)}`)
    expect('moments of sound do not stop it', !statuses.some(status => status.at > first && !status.alerting))
    await clears('steady sound', Date.now())
  },
  // Only what iOS tells the app about a call; a real one needs a real iPhone.
  async call() {
    await openNursery(ROOMS.first)
    start()
    await hearing()
    await wait(5000)
    phoneCall(true)
    await wait(1000)
    const joined = joins
    losePackets(true)
    await quiet('nothing arrives during a call', 70_000)
    expect('no rejoin during a call', joins === joined, `(${joins - joined} rejoins)`)
    phoneCall(false)
    await alarms('still nothing after the call', Date.now(), 28, 38)
    expect('rejoins after the call', joins > joined, `(${joins - joined} rejoins)`)
    losePackets(false)
    await clears('sound again', Date.now())
  },
  async rules() {
    command('setBackgroundAudio', { enabled: true })
    const first = await openNursery(ROOMS.first)
    const second = await openNursery(ROOMS.second)
    start(ROOMS.first, 'First room')
    await hearing()
    await quiet('muted on this phone', 45_000)
    start(ROOMS.second, 'Second room')
    await until(status => status.nurseryId === ROOMS.second, 10_000)
    await hearing('hears the second room after switching')
    await first.call('setLevel', null)
    await quiet('the microphone dies in the room that was left', 45_000)
    start(ROOMS.first, 'First room')
    let from = Date.now()
    await until(status => !status.alerting && status.nurseryId === ROOMS.first, 10_000)
    await alarms('switching to a room with a dead microphone', from, 28, 40)
    expect('names that room', latest().nurseryName === 'First room', latest().nurseryName)
    start(ROOMS.second, 'Second room')
    await until(status => !status.alerting, 10_000)
    await hearing('hears the second room again, alarm off')
    await second.call('setMuted', true)
    const joined = joins
    await alarms('microphone switched off in the nursery', Date.now(), 28, 38)
    expect('no rejoin for a nursery that is muted', joins === joined)
    await second.call('setMuted', false)
    await clears('microphone on again', Date.now())
    command('setBackgroundAudio', { enabled: false })
    await wait(1000)
    simctl('launch', device, 'com.apple.Preferences')
    await second.call('setLevel', null)
    await wait(45_000)
    launch()
    from = Date.now()
    await wait(1500)
    expect('Background sound off: silent while away', !latest().alerting && !alarmLog(50))
    await alarms('room lost while away', from, 28, 40)
    await second.call('setLevel', LIVE)
    await clears('room back', Date.now())
    removed = ROOMS.second
    command('recheck', {})
    const gone = await until(status => status.nurseryRemoved, 10_000)
    expect('a removed room stops, with no alarm', gone !== null && !latest().alerting)
  }
}
/** Alarms the app logged, for when its web view is frozen and can't report. */
const alarmLog = (last = Math.ceil((Date.now() - began) / 1000)) => simctl('spawn', device, 'log', 'show', '--last', `${last}s`, '--style', 'compact', '--predicate', 'subsystem == "com.riselight.app" AND eventMessage BEGINSWITH "Drop alarm"').split('\n').filter(line => line.includes('Drop alarm:')).join('\n')

try {
  launch()
  await CHECKS[check]()
  const logged = alarmLog()
  if (logged) log(`app log:\n${logged}`)
} catch (error) {
  results.push(false)
  log('FAIL', error.stack, JSON.stringify(latest()))
} finally {
  // Off first: the alarm plays on this Mac's speakers.
  command('stop', {})
  await wait(600)
  for (const undo of cleanup.reverse()) await undo()
}
log(results.every(Boolean) ? 'ALL PASSED' : 'FAILED')
process.exit(results.every(Boolean) ? 0 : 1)
