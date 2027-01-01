// Checks the parent's drop alarm in a simulator, with the real app, a throwaway
// local LiveKit server and a made-up nursery. Nothing leaves this Mac.
//   node ios/alarm-check/run.mjs <App.app> <check> [minutes]
// Needs `brew install livekit`. See "Checking the alarm" in CAPACITOR.md.
import { execFileSync, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { connect, createServer as createRelay } from 'node:net'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from '@playwright/test'
import { AccessToken, RoomServiceClient } from 'livekit-server-sdk'

const [app, check = 'no-packets', minutes = '30'] = process.argv.slice(2)
const HERE = import.meta.dirname
const BUNDLE = 'com.riselight.app'
const PORT = Number(process.env.PORT ?? 18100)
const SIMULATOR = process.env.SIMULATOR ?? 'alarm-check'
const DEVICE = process.env.DEVICE ?? 'iPhone 17' // the kind to make, if it isn't there yet
const KIND = DEVICE.startsWith('iPad') ? 'iPad' : 'phone' // what the page calls it
const LIVE = -50 // dBFS RMS: a room with somebody in it
const QUIET = -88 // an iPad's own noise in a silent room, without automatic gain
const ROOMS = { first: '00000000-0000-4000-8000-000000000001', second: '00000000-0000-4000-8000-000000000002' }

const [FIRST, SECOND] = [ROOMS.first, ROOMS.second]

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
// One for each room, so that the phone can lose one of them. With LIVEKIT_IMAGE each runs in a container.
const serve = port => {
  const options = ['--bind', '0.0.0.0', '--node-ip', host, '--config-body', JSON.stringify({
    port, keys: { check: secret }, rtc: { tcp_port: 0, udp_port: port + 1, use_external_ip: false }, logging: { level: 'error' }
  })]
  const image = process.env.LIVEKIT_IMAGE
  const name = `alarm-check-${port}`
  const [program, ...args] = image
    ? ['docker', 'run', '--rm', '--name', name, '-p', `${port}:${port}`, '-p', `${port + 1}:${port + 1}/udp`, image, ...options]
    : ['livekit-server', ...options]
  const server = spawn(program, args, { stdio: ['ignore', 'ignore', 'inherit'] })
  cleanup.push(() => {
    if (image) try { execFileSync('docker', ['kill', name], { stdio: 'ignore' }) } catch {}
    server.kill('SIGCONT')
    server.kill('SIGKILL')
  })
  return server
}
const portOf = { [ROOMS.first]: PORT + 1, [ROOMS.second]: PORT + 3 }
const liveKit = serve(portOf[ROOMS.first])
serve(portOf[ROOMS.second])
const urlOf = room => `ws://${host}:${portOf[room]}`

// The phone's way to anything over TCP, for the checks about reception: what goes over
// UDP is lost in the shim. iOS isn't told, as when a phone shows a network that carries nothing.
const WEAK = ['quick-reconnect', 'direct-reception', 'direct-reception-background', 'direct-reception-home', 'direct-unanswered'].includes(check)
const wires = new Set()
/** Since when the phone has had no reception; null while it has. */
let goneSince = null
/** LiveKit's signalling can't be reached: a connection to it fails at once. */
let isLiveKitRefused = false
/** Our server takes requests for a token and never answers. */
let isServerHanging = false
const wayTo = async (target, isLiveKit = false) => {
  const relay = createRelay(phone => {
    phone.on('error', () => {})
    if (isLiveKit && isLiveKitRefused) return phone.destroy()
    // Begun without reception: never answered, not even once there is some again.
    if (goneSince !== null) return
    const far = connect(target, '127.0.0.1').on('error', () => phone.destroy())
    phone.pipe(far).pipe(phone)
    const wire = { phone, far, isLiveKit }
    wires.add(wire)
    phone.on('close', () => { wires.delete(wire); far.destroy() })
    far.on('close', () => phone.destroy())
  }).listen(0)
  await once(relay, 'listening')
  cleanup.push(() => relay.close())
  return relay.address().port
}
const reception = there => {
  const lasted = goneSince === null ? 0 : Date.now() - goneSince
  for (const { phone, far } of wires) {
    if (!there) { phone.unpipe(far); far.unpipe(phone); phone.pause(); far.pause() }
    // Nobody keeps a connection that long without a word.
    else if (lasted > 30_000) phone.destroy()
    else phone.pipe(far).pipe(phone)
  }
  goneSince = there ? null : Date.now()
  cutNetwork(!there)
}
/** Ends the phone's connections to LiveKit's signalling and nothing else, which it answers with a quick reconnect. */
const hangUp = () => { for (const { phone, isLiveKit } of wires) if (isLiveKit) phone.destroy() }
const phoneUrlOf = WEAK ? Object.fromEntries(await Promise.all(Object.entries(portOf).map(async ([room, port]) => [room, `ws://${host}:${await wayTo(port, true)}`]))) : null
const tokenFor = (room, identity, role) => {
  const token = new AccessToken('check', secret, { identity, metadata: JSON.stringify({ role }) })
  token.addGrant({ roomJoin: true, room, canPublish: role === 'monitor', canSubscribe: role !== 'monitor' })
  return token.toJwt()
}

// Stand-in for our API, and the line to the parent page.
const statuses = []
/** The same for rooms next to each other, by room. */
const roomStatuses = { [ROOMS.first]: [], [ROOMS.second]: [] }
const NAMES = { [ROOMS.first]: 'First room', [ROOMS.second]: 'Second room' }
const commands = []
/** What the real monitor page showed. */
const pages = []
/** Who loaded a page of another site, and what the frames put into the app's page show. */
const outside = []
const frames = []
let removed = null
/** Streaming over the home Wi-Fi, for the checks about it. */
const direct = check.startsWith('direct') ? await import('./direct.mjs').then(({ openDirect }) => openDirect({ app: check !== 'direct-off' })) : null
if (direct) cleanup.push(direct.close)
const servicePort = direct && WEAK ? await wayTo(direct.port) : null
/** What the phone asked our server for, by path and purpose. */
const calls = []
const asked = (path, from = 0) => calls.filter(call => call.at >= from && call.path === path).length
let joins = 0
const joinsOf = { [ROOMS.first]: 0, [ROOMS.second]: 0 }
/** Until iOS is ready for a check, the app gets nothing done here. */
let preparing = true
const server = createServer(async (request, response) => {
  response.setHeader('access-control-allow-origin', '*')
  if (preparing) { response.writeHead(503); return response.end() }
  if (request.method === 'OPTIONS') { response.writeHead(204, { 'access-control-allow-headers': '*, authorization', 'access-control-allow-methods': '*' }); return response.end() }
  let body = ''
  for await (const chunk of request) body += chunk
  const json = (value, status = 200) => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(value)) }
  const file = (path, type) => { response.writeHead(200, { 'content-type': type }); response.end(readFileSync(path)) }
  if (request.url.startsWith('/outside')) {
    outside.push({ what: request.url.split('?')[1], safari: /Safari\//.test(request.headers['user-agent']) })
    response.writeHead(200, { 'content-type': 'text/html' })
    return response.end('outside')
  }
  const asking = direct?.answer(request.url, request.headers, body ? JSON.parse(body) : {})
  if (request.headers.authorization?.startsWith('Device phone.')) {
    calls.push({ at: Date.now(), path: request.url, purpose: body ? JSON.parse(body).purpose : undefined, lost: goneSince !== null })
    if (goneSince !== null || (isServerHanging && request.url === '/media-token')) return
    if (asking?.url && servicePort) asking.url = asking.url.replace(`:${direct.port}/`, `:${servicePort}/`)
  }
  if (asking) return json(asking)
  switch (request.url) {
    case '/direct-nursery.mjs': response.writeHead(200, { 'content-type': 'text/javascript' }); return response.end(direct.script)
    case '/nursery': return file(join(HERE, 'nursery.html'), 'text/html')
    case '/livekit-client.mjs': return file(join(HERE, '../../node_modules/livekit-client/dist/livekit-client.esm.mjs'), 'text/javascript')
    case '/status': {
      const status = { at: Date.now(), ...JSON.parse(body) }
      ;(status.alongside ? roomStatuses[status.nurseryId] : statuses).push(status)
      if (process.env.VERBOSE) log('status', JSON.stringify({ room: NAMES[status.nurseryId], state: status.state, present: status.nurseryPresent, heard: status.heard, direct: status.direct, alerting: status.alerting }))
      return json({})
    }
    case '/frame': frames.push(JSON.parse(body)); return json({})
    case '/page': pages.push({ at: Date.now(), ...JSON.parse(body) }); return json({})
    case '/nurseries': return json({ familyName: '', homeNurseryId: FIRST, canManage: true, nurseries: Object.entries(NAMES).filter(([id]) => id !== removed).map(([id, displayName]) => ({ id, displayName, online: true })) })
    case '/commands': return json(commands.splice(0))
    case '/media-token': {
      const { nurseryId: id = ROOMS.first, purpose = 'audio' } = JSON.parse(body || '{}')
      if (id === removed) return json({ reason: 'nursery_removed', nurseryName: 'Second room' }, 410)
      if (purpose === 'audio') { joins++; joinsOf[id]++ }
      if (process.env.VERBOSE) log('token', NAMES[id], purpose)
      const name = NAMES[id]
      return json({ token: await tokenFor(id, `phone:${purpose}`, 'owner'), wsUrl: phoneUrlOf?.[id] ?? urlOf(id), nursery: { id, displayName: name }, nurseryCount: 2, ...(direct && { direct: true }), ...(direct?.state.app && { directInApp: true }) })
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
const openNursery = async (room, { dtx = false, level = LIVE, capture = false, video = false, liveKitOnly = false } = {}) => {
  const context = await browser.newContext({ permissions: ['microphone', 'camera'] })
  const page = await context.newPage()
  page.on('pageerror', error => log('nursery page:', error.message))
  await page.goto(`http://localhost:${PORT}/nursery`)
  await page.waitForFunction(() => window.nursery)
  await page.evaluate(options => window.nursery.start(options), { url: urlOf(room), token: await tokenFor(room, `${room}:nursery`, 'monitor'), dtx, capture, video: video && NAMES[room] })
  const call = (method, ...args) => page.evaluate(([name, values]) => window.nursery[name](...values), [method, args])
  if (!capture) await call('setLevel', level)
  if (direct && !liveKitOnly) await call('startDirect', `ipad-${room}`, room)
  return { call }
}

// The real app with a test page for its web view, in a simulator of its own.
const prepareApp = () => {
  const copy = join(mkdtempSync(join(tmpdir(), 'alarm-check-')), 'App.app')
  cleanup.push(() => rmSync(join(copy, '..'), { recursive: true }))
  cpSync(app, copy, { recursive: true })
  if (['direct-page', 'two-rooms-page', 'ring-page', 'loud-page', 'sound-only', 'held-notifications', 'held-stop', 'held-website-check', 'frames'].includes(check)) {
    if (!process.env.WEB) throw new Error('WEB: a folder made by npm run generate, see CAPACITOR.md')
    rmSync(join(copy, 'public'), { recursive: true })
    cpSync(process.env.WEB, join(copy, 'public'), { recursive: true })
    const page = readFileSync(join(copy, 'public/index.html'), 'utf8')
    const helper = readFileSync(join(HERE, 'page.js'), 'utf8').replace('SERVER', `http://localhost:${PORT}`).replace('START', check === 'held-notifications' ? '/' : '/monitor/').replace('ROOMS', JSON.stringify(Object.entries(NAMES).map(([id, displayName]) => ({ id, displayName }))))
    writeFileSync(join(copy, 'public/index.html'), page.replace('<head>', () => `<head><script>${helper}</script>`))
  } else {
    writeFileSync(join(copy, 'public/index.html'), readFileSync(join(HERE, 'parent.html'), 'utf8').replace('SERVER', `http://localhost:${PORT}`))
  }
  execFileSync('plutil', ['-replace', 'NSAppTransportSecurity', '-json', '{"NSAllowsLocalNetworking":true}', join(copy, 'Info.plist')])
  const devices = Object.values(JSON.parse(simctl('list', 'devices', '-j')).devices).flat()
  const found = devices.find(device => device.name === SIMULATOR)
  const id = found?.udid ?? simctl('create', SIMULATOR, DEVICE)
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
execFileSync('xcrun', ['--sdk', 'iphonesimulator', 'clang', '-target', `${process.arch === 'arm64' ? 'arm64' : 'x86_64'}-apple-ios15.0-simulator`, '-dynamiclib', '-fobjc-arc', '-framework', 'Foundation', '-framework', 'AVFAudio', '-framework', 'UserNotifications', join(HERE, 'shim.m'), '-o', shim])
const dropFlag = join(shim, '../drop')
/** Loses the audio packets on their way into the phone; everything stays connected. */
const losePackets = lose => lose ? writeFileSync(dropFlag, '') : rmSync(dropFlag, { force: true })
/** Loses everything the phone receives over UDP, like a network outage that spares signaling. */
const cutNetwork = cut => cut ? writeFileSync(`${dropFlag}-udp`, '') : rmSync(`${dropFlag}-udp`, { force: true })
/** The same for one room only: the phone gets nothing from its server. */
const cutRoom = (room, cut) => cut ? writeFileSync(`${dropFlag}-udp-${portOf[room] + 1}`, '') : rmSync(`${dropFlag}-udp-${portOf[room] + 1}`, { force: true })
/** Away from the home Wi-Fi: only LiveKit reaches the phone. The page's own picture is not affected. */
const leaveHome = away => away ? writeFileSync(`${dropFlag}-home`, '') : rmSync(`${dropFlag}-home`, { force: true })
/** Tells the app that a phone call began or ended. */
const phoneCall = on => on ? writeFileSync(`${dropFlag}-call`, '') : rmSync(`${dropFlag}-call`, { force: true })
let pid = 0
const launch = (extra = {}) => { pid = Number(execFileSync('xcrun', ['simctl', 'launch', device, BUNDLE], { env: { ...process.env, SIMCTL_CHILD_DYLD_INSERT_LIBRARIES: shim, SIMCTL_CHILD_ALARM_CHECK_DROP: dropFlag, ...SILENT, SIMCTL_CHILD_ALARM_CHECK_LIVEKIT: `,${Object.values(portOf).map(port => port + 1).join()},`, ...(['held-notifications', 'held-stop'].includes(check) && { SIMCTL_CHILD_ALARM_CHECK_DELIVER: '1' }), ...(check === 'no-notifications' && { SIMCTL_CHILD_ALARM_CHECK_ASK: '1' }), ...(WEAK && { SIMCTL_CHILD_ALARM_CHECK_COUNT: '1' }), ...extra }, encoding: 'utf8' }).split(':').at(-1)) }
// iOS's question stays up after the check that really asked it, and then the next one's app never counts as open.
if (['no-notifications', 'ring-page'].includes(check)) cleanup.push(() => { try { simctl('shutdown', device) } catch {} })
cleanup.push(() => { try { simctl('terminate', device, BUNDLE) } catch {} })
/** The parent has refused notifications; made up, as nobody can tap iOS's question here. */
const REFUSE = { SIMCTL_CHILD_ALARM_CHECK_REFUSE: '1' }
const command = (method, options) => { commands.push({ method, options }) }
const SILENT = process.env.SILENT && { SIMCTL_CHILD_ALARM_CHECK_SILENT: '1' }
const start = (nurseryId, nurseryName) => command('start', { apiBase: `http://localhost:${PORT}`, deviceId: 'phone', secret: 'secret', nurseryId, nurseryName, muted: true })
const seen = room => room ? roomStatuses[room] : statuses
const latest = room => seen(room).at(-1)
const until = async (test, timeout, room) => {
  const from = Date.now()
  for (; Date.now() - from < timeout; await wait(50)) if (latest(room) && test(latest(room))) return latest(room).at
  return null
}
/** What the shim wrote: notifications, and the alarm's sound. */
const events = () => existsSync(`${dropFlag}-log`) ? readFileSync(`${dropFlag}-log`, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : []
/** The notifications that are up now, by id. */
const notifications = () => {
  const up = {}
  for (const event of events()) {
    if (event.removed) delete up[event.removed]
    else if (event.posted && !event.later) up[event.posted] = event
  }
  return up
}
/** The process of one of this simulator's own iOS services; undefined if it isn't running. */
const serviceNamed = name => {
  const processes = execFileSync('ps', ['-axww', '-o', 'pid=,ppid=,command='], { encoding: 'utf8' }).split('\n').map(line => line.trim().split(/\s+/))
  const simulator = processes.find(([, , ...command]) => command.join(' ').includes('launchd_sim') && command.join(' ').includes(device))[0]
  const found = processes.find(([, parent, ...command]) => parent === simulator && command.join(' ').includes(name))
  return found && Number(found[0])
}
const isAppAlive = () => { try { return process.kill(pid, 0) } catch { return false } }
/** Really heard: the app is there, its position moves and it is loud, not just that the app asked for it. */
const alarmSounds = () => isAppAlive() && Boolean(events().findLast(event => 'sounding' in event)?.sounding)
/** "Ring if the sound stays gone for 2 minutes", off until the page sends it. */
const setRing = (enabled, nursery = false) => command('setLostSoundRing', { enabled, nursery })
/** The parent was told of a lost room, at any time so far. */
const warnings = () => events().filter(event => event.posted?.startsWith('riselight-monitor-drop')).length
/** The ring starts `min` to `max` seconds after `from`, and not before. */
const rings = async (what, from, min = 118, max = 126) => {
  while (!alarmSounds() && Date.now() - from < (max + 20) * 1000) await wait(100)
  const took = (Date.now() - from) / 1000
  expect(`${what}: rings in ${min} to ${max} s`, alarmSounds() && took >= min && took <= max, `after ${took.toFixed(1)} s`)
}
/** No ring until `until`, however short. */
const staysSilent = async (what, until) => {
  const from = events().length
  const sounded = alarmSounds()
  await wait(until - Date.now())
  expect(`${what}: silent`, !sounded && !events().slice(from).some(event => event.sounding))
}
const goesSilent = async what => {
  for (const from = Date.now(); alarmSounds() && Date.now() - from < 5000;) await wait(100)
  expect(`${what}: silent again`, !alarmSounds())
}
/** The call to iOS's notification service that has had no answer yet, and for how long. */
const waitingForService = () => {
  const last = events().findLast(event => event.asks || event.answered)
  return last?.asks ? `${last.asks} unanswered for ${seconds(Date.now() - last.at)}` : 'the notification service answered everything'
}
/**
 * For up to several minutes after a simulator started, new or not, iOS answers no app
 * about notifications: SpringBoard's own start was seen waiting for its task scheduler. The
 * alarm sounds meanwhile (`held-notifications`), but there is no notification to check.
 */
const notificationsReady = async () => {
  const from = Date.now()
  launch({ SIMCTL_CHILD_ALARM_CHECK_PROBE: '1' })
  while (!events().some(event => event.ready)) {
    if (Date.now() - from > 600_000) throw new Error(`iOS's notification service: ${waitingForService()}`)
    await wait(500)
  }
  simctl('terminate', device, BUNDLE)
  rmSync(`${dropFlag}-log`)
  preparing = false
  log(`iOS's notification service answered after ${seconds(Date.now() - from)}`)
}
const results = []
// Leave no LiveKit server behind on the port when interrupted.
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, async () => { for (const undo of cleanup.reverse()) await undo(); process.exit(1) })
const expect = (what, ok, detail = '') => { results.push(ok); log(ok ? 'PASS' : 'FAIL', what, detail) }
const hearing = async (what = 'hears the nursery', room) => {
  const at = await until(status => status.nurseryPresent && !status.alerting, 120_000, room)
  if (at === null) throw new Error(`never ${what}`)
  expect(what, true)
}
const screenshot = name => simctl('io', device, 'screenshot', join(process.env.SHOTS ?? tmpdir(), `alarm-${check}-${name}.png`))
/** The alarm goes off `min` to `max` seconds after `from`. */
const alarms = async (what, from, min, max, room) => {
  const at = await until(status => status.alerting, GIVE_UP * 1000, room)
  const took = at === null ? null : (at - from) / 1000
  expect(`${what}: alarm in ${min} to ${max} s`, took !== null && took >= min && took <= max, took === null ? `none after ${GIVE_UP} s, status ${JSON.stringify(latest(room))}` : `after ${took.toFixed(1)} s`)
  if (at !== null) screenshot('alarm')
}
const quiet = async (what, ms, room) => {
  const from = seen(room).length
  await wait(ms)
  const since = seen(room).slice(from)
  expect(`${what}: no alarm in ${seconds(ms)}`, !latest(room).alerting && !since.some(status => status.alerting), `(${since.filter(s => !s.nurseryPresent).length} moments not heard)`)
}
const clears = async (what, from, room) => {
  const at = await until(status => !status.alerting && status.nurseryPresent, 20_000, room)
  expect(`${what}: alarm clears`, at !== null, at === null ? '' : `after ${seconds(at - from)}`)
}

// Two rooms at once. Only the second is played, and on this Mac's speakers.
const startNextTo = (nurseryId, muted) => command('start', { apiBase: `http://localhost:${PORT}`, deviceId: 'phone', secret: 'secret', nurseryId, nurseryName: NAMES[nurseryId], muted, alongside: true })
const startBoth = async options => {
  const nurseries = { [FIRST]: await openNursery(FIRST, options), [SECOND]: await openNursery(SECOND, options) }
  startNextTo(FIRST, true)
  startNextTo(SECOND, false)
  await hearing('hears the first room', FIRST)
  await hearing('hears the second room', SECOND)
  await wait(10_000)
  return nurseries
}
/** Whether a room was heard without a break since `from`. */
const heardSince = (room, from) => latest(room).heard && !roomStatuses[room].some(status => status.at > from && (!status.heard || status.alerting))
const undisturbed = (what, room, from) => expect(`${what}: ${NAMES[room]} heard without a break`, heardSince(room, from),
  JSON.stringify(roomStatuses[room].filter(status => status.at > from).map(({ at, state, heard, alerting }) => ({ after: at - from, state, heard, alerting }))))
const dropId = room => `riselight-monitor-drop-${room}`
/** Exactly these rooms have a notification, each named, and nothing rings: that is off. */
const alarmsUp = async (what, ...rooms) => {
  await wait(1000)
  expect(`${what}: no ring`, !alarmSounds())
  const up = notifications()
  const drops = Object.keys(up).filter(id => id.startsWith('riselight-monitor-drop'))
  expect(`${what}: ${rooms.length ? `notification for ${rooms.map(room => NAMES[room]).join(' and ')}` : 'no notification'}`,
    drops.length === rooms.length && rooms.every(room => up[dropId(room)]?.title === `${NAMES[room]}: monitor lost`),
    `${JSON.stringify(drops.map(id => `${up[id].title} | ${up[id].body}`))}, ${waitingForService()}`)
}
/** Alarms logged by the app, for when its web view is frozen. */
const loggedAlarm = async (room, from, min, max, what) => {
  let at = null
  while (at === null && Date.now() - from < GIVE_UP * 1000) {
    await wait(500)
    if (notifications()[dropId(room)]) at = Date.now()
  }
  const took = (at - from) / 1000
  expect(`${what}: alarm in ${min} to ${max} s`, at !== null && took >= min && took <= max, at === null ? 'none' : `after about ${took.toFixed(1)} s`)
}

/** The app says of each of these that nothing listens to it. */
const saysStopped = async (what, ...rooms) => {
  for (const room of rooms) {
    const at = await until(status => status.state === 'stopped', 3000, room)
    expect(`${what}: ${NAMES[room]} is reported as stopped`, at !== null && !latest(room).heard && !latest(room).alerting, JSON.stringify(latest(room)))
  }
}

/** The real page shows this. */
const shows = async (what, test, timeout = 60_000) => {
  const from = Date.now()
  while (!(pages.length && test(pages.at(-1))) && Date.now() - from < timeout) await wait(100)
  const now = pages.at(-1)
  const ok = Boolean(now && test(now))
  expect(what, ok, `after ${seconds(Date.now() - from)}${ok ? '' : `: ${JSON.stringify(now)}`}`)
}
const tap = label => command('tap', label)

/** Which phones LiveKit has in a room, every second, so that what it would charge for can be measured. */
const presence = []
const watchLiveKit = () => {
  const clients = Object.entries(portOf).map(([room, port]) => [room, new RoomServiceClient(`http://127.0.0.1:${port}`, 'check', secret)])
  const timer = setInterval(async () => {
    for (const [room, client] of clients) {
      const there = await client.listParticipants(room).catch(() => [])
      presence.push({ at: Date.now(), room, phones: there.map(({ identity }) => identity).filter(identity => identity.startsWith('phone:')) })
    }
  }, 1000)
  cleanup.push(() => clearInterval(timer))
}
/** Seconds that a phone's connection spent in LiveKit since `from`, and how often it was looked at. */
const inLiveKit = (from, room) => {
  const looks = presence.filter(look => look.at >= from && (!room || look.room === room))
  return { seconds: looks.reduce((sum, { phones }) => sum + phones.length, 0), looks: looks.length }
}
const freeOfLiveKit = (what, from, room) => {
  const { seconds: used, looks } = inLiveKit(from, room)
  expect(`${what}: LiveKit isn't used`, used === 0 && looks > 5, `(${used} participant seconds in ${looks} looks)`)
}
/** The page of the app that was closed may live on for a moment, and take a command meant for the next. */
const reopen = async () => {
  simctl('terminate', device, BUNDLE)
  await wait(2000)
  statuses.length = 0
  launch()
  await until(() => true, 30_000)
}
const onDirect = (what, room, timeout = 30_000) => until(status => status.direct === true && status.heard !== false && status.nurseryPresent, timeout, room)
  .then(at => { expect(`${what}: plays directly`, at !== null, at === null ? JSON.stringify(latest(room)) : ''); return at })
const onLiveKit = (what, room, timeout = 30_000) => until(status => !status.direct && status.nurseryPresent && status.state === 'connected', timeout, room)
  .then(at => { expect(`${what}: plays through LiveKit`, at !== null, at === null ? JSON.stringify(latest(room)) : ''); return at })

const loudId = room => `riselight-monitor-loud${room ? `-${room}` : ''}`
/** What the parent was told about loud rooms since the event numbered `from`. */
const toldLoud = (from = 0) => events().slice(from).filter(event => event.posted?.startsWith('riselight-monitor-loud'))
/** A notification about a loud room comes `min` to `max` seconds after `from`. */
const tellsLoud = async (what, from, min, max, title) => {
  const before = events().findIndex(event => event.at >= from)
  const count = before < 0 ? events().length : before
  while (!toldLoud(count).length && Date.now() - from < (max + 10) * 1000) await wait(100)
  const [told] = toldLoud(count)
  const took = told && (told.at - from) / 1000
  expect(`${what}: told in ${min} to ${max} s`, Boolean(told) && took >= min && took <= max, told ? `after ${took.toFixed(1)} s` : 'never')
  expect(`${what}: a normal notification, apart from the others`, told?.title === title && told?.level === 1 && told?.thread === 'riselight-monitor-loud', JSON.stringify(told))
  return told
}
/** A loud room, with one room on either path. Lost sound comes first in all of it. */
const loudRoom = async nursery => {
  const cry = on => nursery.call('setCry', on)
  const cried = async (what, ms) => { const from = events().length; await cry(true); await wait(ms); await cry(false); return { what, from } }
  const leave = async () => { simctl('launch', device, 'com.apple.Preferences'); await wait(3000) }
  const open = async () => { simctl('launch', device, BUNDLE); await wait(3000) }
  expect('off until the parent turns it on', latest().loudAlerts === false && !latest().loud, JSON.stringify(latest()))
  await leave()
  let { from } = await cried('off', 25_000)
  expect('off: nothing is said', toldLoud(from).length === 0)
  await open()
  command('setLoudAlerts', { enabled: true })
  await wait(15_000)
  expect('on, and the app says so', latest().loudAlerts === true && !latest().loud, JSON.stringify(latest()))

  let at = Date.now()
  await cry(true)
  let loud = await until(status => status.loud, 30_000)
  expect('app open: says loud in 5 to 15 s, muted here', loud !== null && loud - at >= 5000 && loud - at <= 15_000 && latest().muted, `after ${loud && seconds(loud - at)}`)
  await wait(3000)
  expect('app open: no notification', toldLoud().length === 0)
  await cry(false)
  const over = await until(status => !status.loud, 30_000)
  expect('and that it is over', over !== null)

  // A new spell without waiting for five calm minutes.
  const afresh = async () => { command('setLoudAlerts', { enabled: false }); await wait(1500); command('setLoudAlerts', { enabled: true }); await wait(15_000) }
  await afresh()
  await leave()
  const bang = await cried('a cry of 3 s', 3000)
  await wait(20_000)
  expect('3 s of crying: nothing is said', toldLoud(bang.from).length === 0)
  at = Date.now()
  await cry(true)
  await tellsLoud('in the background', at, 3, 15, 'First room is loud')

  log('the sound is lost while the room is loud')
  setRing(true)
  // The page is frozen in the background, and takes commands only in the open app.
  await open()
  expect('opening the app takes the notification down', !notifications()[loudId()])
  await wait(2000)
  await leave()
  from = events().length
  await nursery.call('setSending', false)
  at = Date.now()
  while (!notifications()['riselight-monitor-drop'] && Date.now() - at < 60_000) await wait(100)
  const drop = notifications()['riselight-monitor-drop']
  expect('the loss is told in 28 to 38 s', drop && drop.at - at >= 28_000 && drop.at - at <= 38_000, drop && seconds(drop.at - at))
  expect('with its own sound and words', drop?.title === 'First room: monitor lost' && drop?.level === 1 && Boolean(drop?.sound), JSON.stringify(drop))
  await rings('and the ring comes', at)
  expect('nothing is said about loud meanwhile, and nothing of it is left', toldLoud(from).length === 0 && !notifications()[loudId()])
  expect('the warning is still there', Boolean(notifications()['riselight-monitor-drop']))
  from = events().length
  await nursery.call('setSending', true)
  await goesSilent('sound again')
  const again = await tellsLoud('still loud after the loss: told again', Date.now(), 10, 40, 'First room is loud')
  await open()
  await wait(8000)
  from = events().length
  await leave()
  await wait((again?.at ?? Date.now()) + 65_000 - Date.now())
  const locked = toldLoud(from)
  expect('locked while it is loud: told, a minute after the last time', locked.length === 1 && locked[0].title === 'First room is loud' && locked[0].at - again?.at >= 59_000, JSON.stringify(locked))
  await cry(false)
  await open()
  await clears('sound again', Date.now())

  log('a nursery is never told')
  await afresh()
  setRing(false, true)
  await wait(2000)
  from = events().length
  await leave()
  await cried('as a nursery', 25_000)
  expect('a nursery: nothing is said', toldLoud(from).length === 0)
}

/**
 * One room is lost and rings while the other cries for over five minutes: each is told on
 * its own time, and the loud one neither covers the warning nor sounds over the ring.
 */
const twoRoomsLoud = async () => {
  const nursery = { [FIRST]: await openNursery(FIRST), [SECOND]: await openNursery(SECOND) }
  command('setBackgroundAudio', { enabled: true })
  setRing(true)
  command('setLoudAlerts', { enabled: true })
  startNextTo(FIRST, true)
  startNextTo(SECOND, true)
  await hearing('hears the first room', FIRST)
  await hearing('hears the second room', SECOND)
  if (direct) for (const room of [FIRST, SECOND]) await onDirect(NAMES[room], room, 60_000)
  await wait(15_000)
  simctl('launch', device, 'com.apple.Preferences')
  await wait(3000)
  const from = events().length
  await nursery[FIRST].call('setSending', false)
  const lost = Date.now()
  await wait(25_000)
  const cried = Date.now()
  await nursery[SECOND].call('setCry', true)
  await tellsLoud('the second room', cried, 3, 15, 'Second room is loud')
  const warned = events().find(event => event.posted === dropId(FIRST))
  await rings('the first room', lost)
  const drop = notifications()[dropId(FIRST)] ?? warned
  expect('its warning came in 28 to 38 s', drop && drop.at - lost >= 28_000 && drop.at - lost <= 38_000, drop && seconds(drop.at - lost))
  expect('both stand next to each other', Boolean(notifications()[dropId(FIRST)] && notifications()[loudId(SECOND)]) && drop.thread !== 'riselight-monitor-loud')
  await wait(cried + 340_000 - Date.now())
  const told = toldLoud(from)
  expect('the second room is told twice in over five minutes', told.length === 2 && told.every(event => event.posted === loudId(SECOND)) && told[1].title === 'Second room is still loud', JSON.stringify(told))
  expect('the second time without a sound: it rings', told[0]?.sound && told[1] && !told[1].sound && alarmSounds())
  expect('the ring never stopped, and the warning stayed', !events().slice(from).some(event => event.sounding === false) && Boolean(notifications()[dropId(FIRST)]))
}

const CHECKS = {
  async loud() {
    command('setBackgroundAudio', { enabled: true })
    const nursery = await openNursery(FIRST)
    start(FIRST, 'First room')
    await hearing()
    await wait(8000)
    await loudRoom(nursery)
  },
  /** Other noise uses up its two alerts. Crying is told all the same, and a fan only once. */
  async 'loud-noise'() {
    command('setBackgroundAudio', { enabled: true })
    const nursery = await openNursery(FIRST)
    command('setLoudAlerts', { enabled: true })
    start(FIRST, 'First room')
    await hearing()
    await wait(75_000)
    simctl('launch', device, 'com.apple.Preferences')
    await wait(3000)
    let from = events().length
    let at = Date.now()
    await nursery.call('setNoise', 'pulsing')
    await tellsLoud('noise with pauses', at, 28, 40, 'First room is loud')
    await wait(at + 400_000 - Date.now())
    expect('400 s of it: told twice', toldLoud(from).length === 2 && toldLoud(from)[1].title === 'First room is still loud', JSON.stringify(toldLoud(from)))
    await nursery.call('setNoise', null)
    await wait(20_000)
    at = Date.now()
    await nursery.call('setCry', true)
    await tellsLoud('then crying', at, 3, 15, 'First room is loud')
    await nursery.call('setCry', false)
    log('five calm minutes')
    await wait(330_000)
    from = events().length
    at = Date.now()
    await nursery.call('setNoise', 'steady')
    await tellsLoud('a fan', at, 28, 40, 'First room is loud')
    await wait(400_000)
    expect('and only once', toldLoud(from).length === 1, JSON.stringify(toldLoud(from)))
  },
  async 'direct-loud'() {
    command('setBackgroundAudio', { enabled: true })
    const nursery = await openNursery(FIRST)
    start(FIRST, 'First room')
    await onDirect('before', undefined, 60_000)
    await wait(12_000)
    await loudRoom(nursery)
  },
  'two-rooms-loud': () => twoRoomsLoud(),
  'direct-two-rooms-loud': () => twoRoomsLoud(),
  // Whether Apple's own sound classifier answers with the app in the background.
  // A simulator isn't a locked iPhone: this only shows that the test itself works.
  async 'apple-detector'() {
    command('setBackgroundAudio', { enabled: true })
    const nursery = await openNursery(FIRST)
    start(FIRST, 'First room')
    await hearing()
    await nursery.call('setCry', true)
    command('startDetectorTest', {})
    await wait(20_000)
    simctl('launch', device, 'com.apple.Preferences')
    await wait(30_000)
    simctl('launch', device, BUNDLE)
    await wait(5000)
    command('detectorTestResult', {})
    await until(status => status.open, 10_000)
    const result = statuses.findLast(status => status.open)
    expect('the test counted sound, open and in the background', result?.open.seconds > 10 && result?.background.seconds > 20, JSON.stringify(result))
  },
  // One room: direct, away from home, back again. Then the ways it can fail.
  async direct() {
    watchLiveKit()
    const nursery = await openNursery(FIRST)
    start(FIRST, 'First room')
    // The first opening asks for a token, which says that direct is on.
    await onDirect('the first opening', undefined, 60_000)
    await wait(12_000)
    let from = Date.now()
    await quiet('a minute of direct', 60_000)
    freeOfLiveKit('a minute of direct', from)
    expect('and asks our server nothing', !calls.some(call => call.at >= from), JSON.stringify(calls.filter(call => call.at >= from)))

    log('away from the home Wi-Fi')
    from = Date.now()
    leaveHome(true)
    let at = await onLiveKit('away from home')
    log(`after ${seconds(at - from)}`)
    await quiet('away from home', 40_000)
    expect('one token for that', asked('/media-token', from) === 1, `${asked('/media-token', from)}`)
    leaveHome(false)
    from = Date.now()
    at = await onDirect('back at home, by itself', undefined, 90_000)
    log(`after ${seconds(at - from)}`)
    await wait(5000)
    from = Date.now()
    await wait(20_000)
    freeOfLiveKit('back at home', from)

    log('the microphone dies')
    await nursery.call('setLevel', null)
    await alarms('dead microphone', Date.now(), 36, 48)
    expect('found while direct', latest().direct === true, JSON.stringify(latest()))
    await nursery.call('setLevel', LIVE)
    await clears('microphone back', Date.now())
    await wait(15_000)

    log('the iPad sends nothing at all, either way')
    await nursery.call('setSending', false)
    await alarms('nothing sent', Date.now(), 28, 38)
    await nursery.call('setSending', true)
    await clears('sent again', Date.now())
  },
  // Opening the app again, as a parent does all day: what is asked of our server and of LiveKit.
  async 'direct-calls'() {
    watchLiveKit()
    await openNursery(FIRST)
    start(FIRST, 'First room')
    await onDirect('the first opening', undefined, 60_000)
    log('first opening asked for', JSON.stringify(calls.map(({ path }) => path)))
    await wait(5000)
    const from = Date.now()
    for (let time = 1; time <= 5; time++) {
      await reopen()
      const opened = Date.now()
      start(FIRST, 'First room')
      const at = await onDirect(`opening ${time}`)
      log(`after ${seconds(at - opened)}: ${JSON.stringify(calls.filter(call => call.at >= opened).map(({ path }) => path))}`)
      await wait(5000)
    }
    freeOfLiveKit('five openings', from)
    expect('five openings: no media token, one ticket each', asked('/media-token', from) === 0 && asked('/connection-ticket', from) === 5 && asked('/direct-grant', from) === 0,
      JSON.stringify(calls.filter(call => call.at >= from).map(({ path }) => path)))
  },
  // On for the browser alone: the app is as it was.
  async 'direct-off'() {
    const nursery = await openNursery(FIRST)
    start(FIRST, 'First room')
    await onLiveKit('on for the browser alone', undefined, 60_000)
    await quiet('on for the browser alone', 30_000)
    expect('never asks about direct', asked('/connection-ticket') === 0 && asked('/direct-grant') === 0 && asked('/media-token') === 1, JSON.stringify(calls))
    expect('and the iPad sends it nothing directly', (await nursery.call('straight')).length === 0)
    await nursery.call('setSending', false)
    await alarms('LiveKit as ever', Date.now(), 28, 38)
  },
  // The family is taken off the app's list while it plays, and an iPad on the old page.
  async 'direct-switched-off'() {
    const nursery = await openNursery(FIRST)
    start(FIRST, 'First room')
    await onDirect('on', undefined, 60_000)
    direct.state.app = false
    await reopen()
    start(FIRST, 'First room')
    await onLiveKit('switched off, at the next opening')
    await quiet('switched off', 20_000)
    const from = Date.now()
    await wait(30_000)
    expect('and stays off', !latest().direct && !calls.some(call => call.at >= from), JSON.stringify(calls.filter(call => call.at >= from)))
    expect('with nothing sent directly', (await nursery.call('straight')).length === 0)
  },
  // With IPAD: an iPad whose page is from before it could send sound and picture apart.
  async 'direct-old-ipad'() {
    if (!process.env.IPAD) throw new Error('IPAD: direct-nursery.ts in a checkout from before the iPhone app streamed directly')
    const nursery = await openNursery(FIRST)
    start(FIRST, 'First room')
    await onLiveKit('an older iPad', undefined, 60_000)
    await wait(5000)
    const from = Date.now()
    await quiet('an older iPad', 60_000)
    expect('is left alone after one try', !statuses.some(status => status.at > from && status.direct) && (await nursery.call('straight')).length === 0 && !calls.some(call => call.at >= from), JSON.stringify(calls))
  },
  // Calls, and the engine that plays direct sound.
  async 'direct-shared'() {
    await openNursery(FIRST)
    start(FIRST, 'First room')
    await onDirect('before', undefined, 60_000)
    await wait(20_000)
    let from = Date.now()
    writeFileSync(`${dropFlag}-engine`, '')
    log('the audio engine stops')
    await wait(20_000)
    expect('the engine did stop', events().some(event => event.engine))
    expect('heard again, without an alarm', latest().nurseryPresent && !statuses.some(status => status.at > from && status.alerting), JSON.stringify(latest()))
    await onDirect('and directly', undefined, 120_000)
    await wait(20_000)

    phoneCall(true)
    from = Date.now()
    await quiet('a call', 45_000)
    phoneCall(false)
    await quiet('after the call', 20_000)
    await onDirect('after the call', undefined, 120_000)
  },
  // The ring counts the same way over the home Wi-Fi, also while the app tries LiveKit in between.
  async 'direct-ring'() {
    command('setBackgroundAudio', { enabled: true })
    const nursery = await openNursery(FIRST)
    start(FIRST, 'First room')
    await onDirect('before', undefined, 60_000)
    await wait(12_000)
    let from = Date.now()
    const lose = async () => { await nursery.call('setSending', false); from = Date.now() }
    const back = async what => {
      await nursery.call('setSending', true)
      await clears(what, Date.now())
      await goesSilent(what)
      await onDirect(`${what}, once steady`, undefined, 120_000)
      await wait(15_000)
    }
    await lose()
    await alarms('sound lost', from, 28, 38)
    await wait(1000)
    const note = notifications()['riselight-monitor-drop']
    expect('one normal notification', warnings() === 1 && note?.level === 1, JSON.stringify(note))
    expect('which doesn\'t blame this phone', !!note?.body && !note.body.includes('lost its connection'), note?.body)
    await staysSilent('ring off, 150 s', from + 150_000)
    expect('still one notification', warnings() === 1, `${warnings()}`)
    setRing(true)
    await rings('turned on after that', Date.now(), 0, 4)
    setRing(true, true)
    await goesSilent('made a nursery')
    setRing(true)
    await rings('a parent\'s again', Date.now(), 0, 4)
    await back('sound again')

    simctl('launch', device, 'com.apple.Preferences')
    await wait(5000)
    await lose()
    await wait(60_000)
    await nursery.call('setSending', true)
    await wait(1500)
    await nursery.call('setSending', false)
    await staysSilent('in the background, first 110 s', from + 110_000)
    await rings('in the background, with a moment of sound', from, 118, 135)
    launch()
    await back('in the background, sound again')

    await nursery.call('setLevel', null)
    from = Date.now()
    await rings('a dead microphone', from)
    expect('all the while direct', latest().direct === true, JSON.stringify(latest()))
    await nursery.call('setLevel', LIVE)
    await clears('microphone back', Date.now())
    await goesSilent('microphone back')
  },
  async 'direct-ring-calls'() {
    const nursery = await openNursery(FIRST)
    start(FIRST, 'First room')
    setRing(true)
    await onDirect('before', undefined, 60_000)
    await wait(12_000)
    const call = async ms => { phoneCall(true); await wait(ms); phoneCall(false) }
    const seenBefore = events().length
    await call(150_000)
    await quiet('after a long call with the iPad sending', 20_000)
    expect('no ring and no notification for the call', warnings() === 0 && !events().slice(seenBefore).some(event => event.sounding))
    await onDirect('after the call', undefined, 120_000)
    await wait(12_000)

    // Dead, so that it stays direct throughout.
    await nursery.call('setLevel', null)
    let from = Date.now()
    await wait(80_000)
    await call(20_000)
    await rings('a call during the 2 minutes adds only its length', from, 136, 150)
    await wait(5000)
    await call(5000)
    await wait(1500)
    const seen = events().length
    const ringing = alarmSounds()
    await wait(12_000)
    expect('a call while it rings: it rings right after, and goes on', ringing && alarmSounds() && !events().slice(seen).some(event => event.sounding === false))
    expect('and the app says so', latest().ringing === true && latest().alerting, JSON.stringify(latest()))
    await nursery.call('setLevel', LIVE)
    await clears('microphone back', Date.now())
    await goesSilent('microphone back')
  },
  async 'direct-background'() {
    watchLiveKit()
    command('setBackgroundAudio', { enabled: true })
    const nursery = await startBoth()
    for (const room of [FIRST, SECOND]) await onDirect(NAMES[room], room, 60_000)
    await wait(12_000)
    simctl('launch', device, 'com.apple.Preferences')
    log('app in the background')
    await wait(10_000)
    let from = Date.now()
    await wait(60_000)
    freeOfLiveKit('a minute in the background', from)
    expect('and the iPads still send to it', (await nursery[FIRST].call('straight')).length === 1 && (await nursery[SECOND].call('straight')).length === 1)
    await alarmsUp('both fine in the background')

    log('away from home in the background')
    leaveHome(true)
    await wait(20_000)
    from = Date.now()
    await wait(20_000)
    expect('both moved to LiveKit', [FIRST, SECOND].every(room => inLiveKit(from, room).seconds > 10), JSON.stringify([FIRST, SECOND].map(room => inLiveKit(from, room))))
    await alarmsUp('away from home in the background')
    leaveHome(false)
    await wait(75_000)
    from = Date.now()
    await wait(15_000)
    freeOfLiveKit('back at home in the background', from)
    await alarmsUp('back at home in the background')

    await nursery[SECOND].call('setLevel', null)
    await loggedAlarm(SECOND, Date.now(), 36, 48, 'second room dies in the background')
    await alarmsUp('one dead in the background', SECOND)
    await nursery[FIRST].call('setSending', false)
    await loggedAlarm(FIRST, Date.now(), 28, 38, 'first room too')
    await alarmsUp('both dead in the background', FIRST, SECOND)
    await nursery[SECOND].call('setLevel', LIVE)
    await nursery[FIRST].call('setSending', true)
    await wait(25_000)
    await alarmsUp('both back in the background')
  },
  // One of two loses its direct stream; the other must not notice.
  async 'direct-two-rooms'() {
    watchLiveKit()
    const nursery = await startBoth()
    for (const room of [FIRST, SECOND]) await onDirect(NAMES[room], room, 60_000)
    await wait(12_000)
    let from = Date.now()
    await wait(45_000)
    for (const room of [FIRST, SECOND]) undisturbed('both direct', room, from)
    freeOfLiveKit('two rooms', from)

    log('the second iPad stops streaming directly')
    from = Date.now()
    await nursery[SECOND].call('stopDirect')
    await onLiveKit('second room', SECOND)
    await wait(15_000)
    undisturbed('the other moved to LiveKit', FIRST, from)
    freeOfLiveKit('the first room', from, FIRST)
    await alarmsUp('one on each path')

    await nursery[SECOND].call('startDirect', `ipad-${SECOND}`, SECOND)
    await onDirect('second room again', SECOND, 90_000)
    await wait(12_000)
    log('the second iPad is gone')
    from = Date.now()
    await nursery[SECOND].call('stopDirect')
    await nursery[SECOND].call('stop')
    await alarms('second room gone', from, 28, 40, SECOND)
    undisturbed('the other alarms', FIRST, from)
    await alarmsUp('second room gone', SECOND)
  },
  // The real page: the picture comes the same way, on a connection of its own.
  async 'direct-page'() {
    watchLiveKit()
    const nursery = { [FIRST]: await openNursery(FIRST, { video: true }), [SECOND]: await openNursery(SECOND, { video: true }) }
    const both = page => page.summary === 'Hearing First room and Second room' && page.rooms.every(room => room.status === 'Live' && !room.alert)
    await shows('both rooms, with pictures', both, 90_000)
    await wait(20_000)
    let from = Date.now()
    const sent = async () => (await Promise.all([FIRST, SECOND].map(room => nursery[room].call('straight')))).flat()
    const before = await sent()
    await wait(30_000)
    const after = await sent()
    expect('sound and picture of each come straight from its iPad', after.length === 4 && after.every(({ bytes }, index) => bytes > (before[index]?.bytes ?? 0)), JSON.stringify(after))
    freeOfLiveKit('two rooms with pictures', from)
    screenshot('both')

    simctl('launch', device, 'com.apple.Preferences')
    log('app in the background')
    await wait(40_000)
    await alarmsUp('in the background')
    from = Date.now()
    simctl('launch', device, BUNDLE)
    await wait(3000)
    pages.length = 0
    await shows('both pictures again', both, 20_000)
    await wait(8000)
    freeOfLiveKit('the return to the app', from)
    log('the return asked for', JSON.stringify(calls.filter(call => call.at >= from).map(({ at, path, purpose }) => `${at - from} ${path} ${purpose ?? ''}`)))
    screenshot('returned')

    from = Date.now()
    simctl('terminate', device, BUNDLE)
    pages.length = 0
    launch()
    await shows('opened again', both, 30_000)
    await wait(8000)
    freeOfLiveKit('opened again', from)
    log('opening the app asked for', JSON.stringify(calls.filter(call => call.at >= from).map(({ path, purpose }) => `${path} ${purpose ?? ''}`)))
    expect('and needs no media token', asked('/media-token', from) === 0 && asked('/connection-ticket', from) === 4)

    for (const room of [FIRST, SECOND]) await nursery[room].call('stopDirect')
    from = Date.now()
    await wait(5000)
    await shows('both go on through LiveKit', both, 30_000)
    await wait(10_000)
    expect('sound and picture of each', inLiveKit(Date.now() - 3500).seconds >= 8, JSON.stringify(presence.slice(-2)))
    await alarmsUp('through LiveKit')
    screenshot('livekit')
  },
  async 'two-rooms'() {
    const nursery = await startBoth()
    let from = Date.now()
    await wait(45_000)
    undisturbed('muted here', FIRST, from)
    undisturbed('played here', SECOND, from)
    await alarmsUp('both fine')

    log('the microphone in the first room, which is muted here, dies')
    await nursery[FIRST].call('setLevel', null)
    from = Date.now()
    await alarms('first room dead', from, 36, 48, FIRST)
    expect('says that its microphone is silent', latest(FIRST).microphoneSilent && !latest(FIRST).heard && latest(FIRST).lostSince > 0)
    undisturbed('the other alarms', SECOND, from)
    await alarmsUp('first room dead', FIRST)

    log('the second room stops sending while the alarm is on')
    await nursery[SECOND].call('setSending', false)
    await alarms('second room dead too', Date.now(), 28, 38, SECOND)
    await alarmsUp('both dead', FIRST, SECOND)

    await nursery[FIRST].call('setLevel', QUIET)
    from = Date.now()
    await clears('first room back', from, FIRST)
    await wait(1000)
    from = Date.now()
    await wait(30_000)
    expect('the second room still alarms', latest(SECOND).alerting)
    undisturbed('the second room rejoins', FIRST, from)
    await alarmsUp('first room back', SECOND)
    expect('rejoined the second room only', joinsOf[FIRST] === 1 && joinsOf[SECOND] > 1, JSON.stringify(Object.values(joinsOf)))
    await nursery[SECOND].call('setSending', true)
    await clears('second room back', Date.now(), SECOND)
    await alarmsUp('both back')

    await wait(5000)
    from = Date.now()
    command('setMuted', { nurseryId: FIRST, muted: false })
    command('setMuted', { nurseryId: SECOND, muted: true })
    await wait(15_000)
    expect('hearing the other room instead', !latest(FIRST).muted && latest(SECOND).muted)
    expect('changes nothing about what is checked', [FIRST, SECOND].every(room => roomStatuses[room].filter(status => status.at > from).every(status => status.heard)))

    removed = SECOND
    from = Date.now()
    command('recheck', { nurseryId: SECOND })
    const gone = await until(status => status.nurseryRemoved, 10_000, SECOND)
    expect('second room removed from the family: it stops', gone !== null && !latest(SECOND).alerting)
    await wait(45_000)
    undisturbed('the other was removed', FIRST, from)
    const note = notifications()[`riselight-monitor-nursery-removed-${SECOND}`]
    expect('says which was removed and which goes on', note?.title === 'Second room was removed' && note.body.includes('still listening to First room'), note?.body)
    const stopped = events().findLast(event => event.posted === 'riselight-monitor-stopped')
    expect('the warning for a stopped app names only what is left', stopped?.title === 'First room: monitor stopped', stopped?.title)
    await nursery[FIRST].call('setSending', false)
    await alarms('the room that is left dies', Date.now(), 28, 38, FIRST)
    await alarmsUp('the room that is left dies', FIRST)
  },
  // Leaving one of two, going back to one, and rooms that never came on.
  async 'two-rooms-changes'() {
    const nursery = await startBoth()
    let from = Date.now()
    command('stop', { nurseryId: SECOND })
    await saysStopped('closed', SECOND)
    await nursery[SECOND].call('setLevel', null)
    await wait(50_000)
    undisturbed('second room closed here', FIRST, from)
    await alarmsUp('no alarm for a room that was closed')
    from = Date.now()
    startNextTo(SECOND, true)
    await alarms('a room opened with a dead microphone', from, 28, 45, SECOND)
    undisturbed('a room joins it', FIRST, from)
    command('stop', { nurseryId: SECOND })
    await alarmsUp('closing the room that alarms')
    await nursery[SECOND].call('stop')
    from = Date.now()
    startNextTo(SECOND, true)
    await until(status => !status.alerting, 5000, SECOND)
    await alarms('a room that is off', from, 28, 40, SECOND)
    undisturbed('the other is off', FIRST, from)
    await alarmsUp('a room that is off', SECOND)
    log('back to one room')
    start(FIRST, 'First room')
    await saysStopped('one room takes over', FIRST, SECOND)
    await until(status => status.nurseryId === FIRST && status.nurseryPresent, 20_000)
    await alarmsUp('one room again')
    await quiet('one room again', 45_000)
    const one = latest()
    expect('reports as one room always did', one.alongside === undefined && one.heard === undefined && one.nurseryPresent, JSON.stringify(one))
    await nursery[FIRST].call('setSending', false)
    await alarms('one room again, lost', Date.now(), 28, 38)
    const drops = Object.keys(notifications()).filter(id => id.startsWith('riselight-monitor-drop'))
    expect('with its own notification', drops.length === 1 && drops[0] === 'riselight-monitor-drop', drops.join())
    startNextTo(FIRST, true)
    startNextTo(SECOND, true)
    for (const room of [FIRST, SECOND]) await until(status => status.state !== 'stopped', 5000, room)
    command('stop', {})
    await saysStopped('everything stops', FIRST, SECOND)
    await alarmsUp('everything stops')
  },
  // What the rooms share: the network, the engine and calls.
  async 'two-rooms-shared'() {
    const nursery = await startBoth()
    let from = Date.now()
    cutNetwork(true)
    log('no network for 45 s')
    await alarms('no network', from, 28, 38, FIRST)
    await alarms('no network', from, 28, 38, SECOND)
    await alarmsUp('no network', FIRST, SECOND)
    await wait(45_000 - (Date.now() - from))
    cutNetwork(false)
    from = Date.now()
    for (const room of [FIRST, SECOND]) {
      const back = await until(status => status.heard && !status.alerting, 90_000, room)
      expect(`${NAMES[room]} returns by itself`, back !== null, back === null ? '' : `after ${seconds(back - from)}`)
    }
    await alarmsUp('network back')

    await wait(20_000)
    from = Date.now()
    writeFileSync(`${dropFlag}-engine`, '')
    log('the audio engine stops')
    await until(status => !status.heard, 5000, FIRST)
    for (const room of [FIRST, SECOND]) {
      const back = await until(status => status.heard, 25_000, room)
      expect(`${NAMES[room]} plays again after the engine stopped`, back !== null && !roomStatuses[room].some(status => status.at > from && status.alerting), back === null ? JSON.stringify(latest(room)) : `after ${seconds(back - from)}`)
    }
    const stops = () => events().filter(event => event.engine).length
    expect('the engine did stop', stops() > 0)

    // Long enough for the engine to count as steady again.
    await wait(70_000)
    cutRoom(SECOND, true)
    const cut = Date.now()
    await until(status => status.state === 'reconnecting', 25_000, SECOND)
    log('the engine stops while the second room is', latest(SECOND).state)
    const before = stops()
    writeFileSync(`${dropFlag}-engine`, '')
    from = Date.now()
    await until(status => !status.heard, 5000, FIRST)
    const again = await until(status => status.heard, 25_000, FIRST)
    expect('First room plays again, whatever the other does', stops() > before && again !== null && !roomStatuses[FIRST].some(status => status.at > from && status.alerting), again === null ? JSON.stringify(latest(FIRST)) : `after ${seconds(again - from)}`)
    await alarms('the other stays lost', cut, 28, 38, SECOND)
    cutRoom(SECOND, false)
    expect('and returns by itself', await until(status => status.heard && !status.alerting, 90_000, SECOND) !== null)
    // Steady, so that these gaps don't count towards the next alarm.
    await wait(15_000)

    phoneCall(true)
    await wait(1000)
    from = Date.now()
    await wait(25_000)
    const wrong = room => roomStatuses[room].some(status => status.at > from && status.microphoneSilent)
    expect('a call says nothing about the microphones', !wrong(FIRST) && !wrong(SECOND) && !latest(FIRST).heard, JSON.stringify([latest(FIRST), latest(SECOND)]))
    phoneCall(false)
    for (const room of [FIRST, SECOND]) await until(status => status.heard, 25_000, room)
    await wait(12_000)
    expect('nor does its end', !wrong(FIRST) && !wrong(SECOND) && latest(FIRST).heard && latest(SECOND).heard)

    await wait(10_000)
    phoneCall(true)
    await wait(1000)
    from = Date.now()
    const paused = events().findLast(event => event.posted === 'riselight-monitor-paused')
    expect('a call: names both rooms', paused?.title === 'First room and Second room: audio paused', paused?.title)
    losePackets(true)
    await wait(60_000)
    expect('nothing arrives during a call: no alarm', ![FIRST, SECOND].some(room => roomStatuses[room].some(status => status.at > from && status.alerting)))
    phoneCall(false)
    from = Date.now()
    await alarms('still nothing after the call', from, 28, 38, FIRST)
    await alarms('still nothing after the call', from, 28, 38, SECOND)
    losePackets(false)
    await clears('sound again', Date.now(), FIRST)
    await clears('sound again', Date.now(), SECOND)

    // Long enough for the gaps so far not to count.
    await wait(15_000)
    await nursery[FIRST].call('setMuted', true)
    from = Date.now()
    await alarms('microphone switched off in the first room', from, 28, 38, FIRST)
    undisturbed('the other switched its microphone off', SECOND, from + 1000)
  },
  // The app in the background, as with the phone locked, and Background sound off.
  async 'two-rooms-background'() {
    command('setBackgroundAudio', { enabled: true })
    const nursery = await startBoth()
    simctl('launch', device, 'com.apple.Preferences')
    log('app in the background')
    await wait(60_000)
    await alarmsUp('both fine in the background')
    await nursery[SECOND].call('setLevel', null)
    await loggedAlarm(SECOND, Date.now(), 36, 48, 'second room dies in the background')
    await alarmsUp('one dead in the background', SECOND)
    await nursery[FIRST].call('setSending', false)
    await loggedAlarm(FIRST, Date.now(), 28, 38, 'first room too')
    await alarmsUp('both dead in the background', FIRST, SECOND)
    await nursery[SECOND].call('setLevel', LIVE)
    await wait(8000)
    await alarmsUp('second room back in the background', FIRST)
    await nursery[FIRST].call('setSending', true)
    await wait(15_000)
    await alarmsUp('both back in the background')
    launch()
    await wait(3000)
    expect('both heard on return', latest(FIRST).heard && latest(SECOND).heard)

    command('setBackgroundAudio', { enabled: false })
    await wait(1000)
    simctl('launch', device, 'com.apple.Preferences')
    await wait(3000)
    const paused = notifications()['riselight-monitor-suspended']
    expect('Background sound off: names both rooms', paused?.title === 'First room and Second room: monitor paused', paused?.title)
    await nursery[SECOND].call('setLevel', null)
    await wait(45_000)
    await alarmsUp('Background sound off: silent while away')
    launch()
    const from = Date.now()
    await wait(1500)
    await alarms('second room lost while away', from, 28, 45, SECOND)
    expect('the first room is heard again', latest(FIRST).heard && !roomStatuses[FIRST].some(status => status.at > from && status.alerting))
    await alarmsUp('second room lost while away', SECOND)
  },
  // The real monitor page on top of the real native audio.
  async 'two-rooms-page'() {
    const nursery = { [FIRST]: await openNursery(FIRST, { video: true }), [SECOND]: await openNursery(SECOND, { video: true }) }
    await shows('opens on both rooms, both heard', page => page.summary === 'Hearing First room and Second room')
    await shows('with moving pictures', page => page.rooms.every(room => room.status === 'Live'), 20_000)
    await wait(2000)
    screenshot('both')
    tap('Mute First room')
    await shows('hears one of them', page => page.summary === 'Hearing Second room only')
    await nursery[FIRST].call('setLevel', null)
    await shows('the muted room dies: it says so', page => page.rooms[0].status === 'Microphone is silent', 20_000)
    await shows('and warns by name', page => /^No sound from First room since/.test(page.rooms[0].alert ?? ''))
    await alarmsUp('the muted room is dead', FIRST)
    expect('the other is untouched', pages.at(-1).rooms[1].alert === null && pages.at(-1).summary === 'Hearing Second room only', JSON.stringify(pages.at(-1)))
    screenshot('one-lost')
    await nursery[FIRST].call('setLevel', LIVE)
    await shows('it is back', page => page.rooms[0].alert === null)
    tap('Muted. Unmute First room')
    await shows('hears both again', page => page.summary === 'Hearing First room and Second room')
    // The phone can't delete its secret, so it stays in the family.
    command('failKeychain', true)
    tap('More')
    await wait(1000)
    tap('Leave this family')
    await wait(1000)
    const joined = joins
    tap('Leave')
    await shows('leaving fails, and says so', page => page.text.includes('Could not leave this family'))
    await shows('both rooms start again', page => joins >= joined + 2 && page.summary === 'Hearing First room and Second room' && page.rooms.every(room => !room.alert), 20_000)
    screenshot('could-not-leave')
    tap('Cancel')
    await nursery[FIRST].call('setSending', false)
    await nursery[SECOND].call('setSending', false)
    await wait(42_000)
    await alarmsUp('both lost after that', FIRST, SECOND)
    await nursery[FIRST].call('setSending', true)
    await nursery[SECOND].call('setSending', true)
    await shows('both back', page => page.summary === 'Hearing First room and Second room' && page.rooms.every(room => !room.alert), 130_000)

    removed = SECOND
    await shows('a removed room says so', page => page.rooms[1]?.alert?.includes('Second room was removed'), 45_000)
    expect('and the other goes on', pages.at(-1).summary.includes('Hearing First room'), pages.at(-1).summary)
    screenshot('removed')
    tap('OK, show one room')
    await shows('one room', page => page.rooms.length === 0 && page.text.includes('Live'))
    await wait(3000)
    screenshot('one')
    await nursery[FIRST].call('setSending', false)
    await wait(40_000)
    expect('no ring', !alarmSounds())
    const drops = Object.keys(notifications()).filter(id => id.startsWith('riselight-monitor-drop'))
    expect('with its notification', drops.join() === 'riselight-monitor-drop', `${drops.join()}, ${waitingForService()}`)
  },
  // Nurseries whose camera fails go on with the sound alone.
  async 'sound-only'() {
    const nursery = { [FIRST]: await openNursery(FIRST), [SECOND]: await openNursery(SECOND, { video: true }) }
    const silent = async what => {
      await alarmsUp(what)
      expect(`${what}: never alarmed, never rejoined`, !alarmLog() && !warnings() && joinsOf[FIRST] === joined, `${alarmLog()} ${joinsOf[FIRST]} joins`)
    }
    await nursery[FIRST].call('say', 'camera')
    const works = "Its camera isn't working, but its microphone is."
    await shows('one without a camera: says so, and both are heard', page => page.rooms[0]?.status === 'Camera failed' && page.rooms[0].sound === 'Mute' &&
      page.rooms[1].status === 'Live' && page.summary === 'Hearing First room and Second room' && page.text.includes(works))
    let joined = joinsOf[FIRST]
    await wait(2000)
    screenshot('two')
    await wait(60_000)
    await silent('two rooms, a minute of sound only')
    await nursery[FIRST].call('say', 'camera-blocked')
    await shows('a refused camera', page => page.rooms[0].status === 'Camera blocked' && page.rooms[0].sound === 'Mute' && page.text.includes('Its camera is blocked, but its microphone is working.'), 10_000)
    await nursery[SECOND].call('showPicture', null)
    await nursery[SECOND].call('say', 'camera')
    await shows('the other loses its camera too', page => page.rooms[1].status === 'Camera failed' && page.summary === 'Hearing First room and Second room', 10_000)
    await nursery[FIRST].call('showPicture', NAMES[FIRST])
    await nursery[FIRST].call('say', null)
    await shows('a camera comes back', page => page.rooms[0].status === 'Live', 20_000)
    await nursery[FIRST].call('showPicture', null)
    await nursery[FIRST].call('say', 'camera')
    await shows('and fails again', page => page.rooms[0].status === 'Camera failed' && page.rooms[0].sound === 'Mute', 10_000)
    simctl('launch', device, 'com.apple.Preferences')
    await wait(60_000)
    await silent('a minute in the background')
    simctl('launch', device, BUNDLE)
    await wait(5000)

    const lost = "Its camera isn't working, and no sound arrives either."
    let before = pages.length
    await nursery[FIRST].call('setLevel', QUIET)
    await wait(20_000)
    await nursery[FIRST].call('setSending', false)
    await wait(4000)
    await nursery[FIRST].call('setSending', true)
    await wait(10_000)
    expect('a quiet room and a short gap leave the words alone', pages.slice(before).every(page => page.text.includes(works) && !page.text.includes(lost)))
    await nursery[FIRST].call('setSending', false)
    let from = Date.now()
    await shows('its sound stops too: the words say so before the alarm', page => page.text.includes(lost) && page.rooms[0].alert === null, 15_000)
    await wait(42_000 - (Date.now() - from))
    await alarmsUp('its sound stops too', FIRST)
    // The reason itself gives way to the red line where the room is small.
    await shows('and the words say so', page => /^No sound from First room since/.test(page.rooms[0].alert ?? '') && page.rooms[0].status === 'Camera failed' && page.rooms[0].sound === 'Mute' && page.rooms[1].alert === null, 5000)
    screenshot('two-lost')
    await nursery[FIRST].call('setSending', true)
    await shows('it is back', page => page.rooms[0].alert === null && page.text.includes(works), 60_000)

    tap('First room')
    await shows('one room, sound only', page => page.rooms.length === 0 && page.text.includes('No picture from First room') && page.text.includes(works) && !/audio/i.test(page.text.replace(/camera and microphone/gi, '')), 20_000)
    const warned = warnings()
    joined = joinsOf[FIRST]
    await wait(2000)
    screenshot('one')
    await wait(60_000)
    await alarmsUp('a minute of one room')
    expect('one room: never alarmed, never rejoined', warnings() === warned && joinsOf[FIRST] === joined)
    await nursery[FIRST].call('setSending', false)
    from = Date.now()
    await shows('one room, its sound stops: the words say so before the alarm', page => page.text.includes(lost) && !/audio lost/i.test(page.text), 15_000)
    await wait(42_000 - (Date.now() - from))
    expect('one room, its sound stops: alarm', Boolean(notifications()['riselight-monitor-drop']))
    await shows('and the words say so', page => /audio lost/i.test(page.text) && page.text.includes(lost), 5000)
  },
  // Off until the parent turns it on, then two minutes after the sound was lost.
  // On an iPad (DEVICE='iPad Air 11-inch (M3)') the notification makes no sound.
  async ring() {
    command('setBackgroundAudio', { enabled: true })
    const nursery = await openNursery(FIRST)
    start()
    await hearing()
    expect('the app says the ring is off', latest().lostSoundRing === false && latest().ringing === false, JSON.stringify(latest()))
    await wait(8000)
    let from = Date.now()
    const lose = async () => { await nursery.call('setSending', false); from = Date.now() }
    const back = async what => { await nursery.call('setSending', true); await clears(what, Date.now()); await wait(15_000) }
    await lose()
    await alarms('sound lost', from, 28, 38)
    await wait(1000)
    const note = notifications()['riselight-monitor-drop']
    expect(`one normal notification, ${DEVICE.startsWith('iPad') ? 'without' : 'with'} sound`, warnings() === 1 && note?.level === 1 && Boolean(note.sound) === !DEVICE.startsWith('iPad'), JSON.stringify(note))
    await staysSilent('off, 150 s', from + 150_000)
    expect('still one notification', warnings() === 1, `${warnings()}`)
    setRing(true)
    await rings('turned on after that', Date.now(), 0, 4)
    await wait(1000)
    expect('the app says so', latest().ringing && latest().lostSoundRing, JSON.stringify(latest()))
    screenshot('ringing')
    setRing(true, true)
    await goesSilent('made a nursery')
    setRing(false)
    await wait(1000)
    setRing(true)
    await rings('a parent\'s again', Date.now(), 0, 4)
    setRing(false)
    await goesSilent('turned off')
    setRing(true)
    await rings('and on', Date.now(), 0, 4)
    await back('sound again')
    await goesSilent('sound again')

    await lose()
    await wait(95_000)
    await back('sound back before 2 minutes')
    await staysSilent('sound back before 2 minutes', from + 150_000)

    // As close to a locked phone as a simulator gets.
    simctl('launch', device, 'com.apple.Preferences')
    await wait(5000)
    await lose()
    await staysSilent('in the background, first 110 s', from + 110_000)
    await rings('in the background', from)
    await nursery.call('setSending', true)
    await wait(8000)
    await goesSilent('in the background, sound again')
  },
  // Moments of sound don't start the two minutes again. Also the sample.
  async 'ring-moments'() {
    const nursery = await openNursery(FIRST)
    start()
    await hearing()
    const sample = async (what, plays) => {
      const seen = events().length
      command('playRingSample', {})
      await wait(4000)
      const since = events().slice(seen)
      expect(`${what}: ${plays ? 'the sample is heard once' : 'no sample'}`, !alarmSounds() && (plays ? since.filter(event => event.sounding).length === 1 : !since.some(event => event.alarm === 'play')), JSON.stringify(since))
      expect(`${what}: the room plays on`, latest().nurseryPresent && !latest().alerting)
    }
    setRing(true)
    await sample('ring turned on', true)
    setRing(true, true)
    await sample('a nursery', false)
    setRing(true)
    await wait(8000)
    await nursery.call('setSending', false)
    const from = Date.now()
    for (const at of [40_000, 100_000]) {
      await wait(at - (Date.now() - from))
      await nursery.call('setSending', true)
      await wait(1500)
      await nursery.call('setSending', false)
    }
    await rings('two moments of sound', from, 118, 135)
    await nursery.call('setSending', true)
    await clears('sound again', Date.now())
    await goesSilent('sound again')
    // The dead microphone's silence arrives all along, also on new connections.
    await wait(15_000)
    await nursery.call('setLevel', null)
    const dead = Date.now()
    await wait(60_000)
    command('recheck', {})
    await rings('a dead microphone, also after a reconnect', dead)
  },
  // The app is told of calls; nothing arrives, though the nursery stays connected.
  async 'ring-calls'() {
    const nursery = await openNursery(FIRST)
    start(FIRST, NAMES[FIRST])
    setRing(true)
    await hearing()
    await wait(12_000)
    const shortCall = async () => { phoneCall(true); await wait(5000); phoneCall(false) }
    const back = async what => { await clears(what, Date.now()); await goesSilent(what); await wait(20_000) }

    losePackets(true)
    await rings('no call', Date.now())
    for (const time of ['a call', 'another']) {
      await wait(5000)
      await shortCall()
      await wait(1500)
      const from = events().length
      const ringing = alarmSounds()
      await wait(12_000)
      expect(`${time} while it rings: it rings right after, and goes on`, ringing && alarmSounds() && !events().slice(from).some(event => event.sounding === false))
      expect(`${time}: the app says so`, latest().ringing === true && latest().alerting, JSON.stringify(latest()))
    }
    losePackets(false)
    await back('sound back')

    losePackets(true)
    let from = Date.now()
    await wait(113_000)
    await shortCall()
    await rings('a call just before the 2 minutes adds only its length', from, 122, 133)
    losePackets(false)
    await back('sound back again')

    await nursery.call('setSending', false)
    from = Date.now()
    for (let time = 0; time < 4; time++) {
      await wait(20_000)
      await shortCall()
    }
    await rings('four calls during the 2 minutes add only theirs', from, 137, 150)
    await nursery.call('setSending', true)
    await clears('sound back at last', Date.now())
    await goesSilent('sound back at last')
  },
  async 'two-rooms-ring'() {
    const nursery = await startBoth()
    setRing(true)
    await nursery[FIRST].call('setSending', false)
    const first = Date.now()
    await wait(80_000)
    await nursery[SECOND].call('setSending', false)
    const second = Date.now()
    await staysSilent('two notifications', second + 34_000)
    await rings('first room', first)
    expect('the first room rings, the second does not yet', latest(FIRST).ringing && !latest(SECOND).ringing, JSON.stringify([latest(FIRST), latest(SECOND)]))
    await nursery[FIRST].call('setSending', true)
    await clears('first room back', Date.now(), FIRST)
    await goesSilent('first room back, second lost for less than 2 minutes')
    await rings('second room, on its own count', second)
    undisturbed('meanwhile', FIRST, Date.now() - 15_000)
    await nursery[SECOND].call('setSending', true)
    await clears('second room back', Date.now(), SECOND)
    await goesSilent('both back')
  },
  // The ring must not need the notification: first iOS's question about them is
  // on the screen, unanswered, and then the parent has refused.
  async 'no-notifications'() {
    const nursery = await openNursery(FIRST)
    const ringWithout = async (what, answer) => {
      start(FIRST, NAMES[FIRST])
      await hearing(`${what}: hears the nursery`)
      await wait(8000)
      expect(`${what}: the app knows`, latest().notifications === answer, `${latest().notifications}`)
      await nursery.call('setSending', false)
      const from = Date.now()
      await rings(what, from)
      screenshot(answer)
      await nursery.call('setSending', true)
    }
    setRing(true)
    await ringWithout('unanswered', 'unanswered')
    simctl('terminate', device, BUNDLE)
    // Its web view may go on for a moment, and take a command meant for the next one.
    await wait(3000)
    statuses.length = 0
    rmSync(`${dropFlag}-log`)
    launch(REFUSE)
    await until(() => true, 60_000)
    await ringWithout('refused', 'off')
  },
  // The real page: what it says while nothing would alert the parent, and its switch.
  // The switch, "Loud now" and the hidden test of Apple's detector, as a parent meets them.
  async 'loud-page'() {
    const nursery = { [FIRST]: await openNursery(FIRST, { video: true }), [SECOND]: await openNursery(SECOND, { video: true }) }
    const calm = page => page.summary === 'Hearing First room and Second room' && page.rooms.every(room => room.status === 'Live')
    await shows('both rooms live', calm)
    command('openAlerts')
    await shows('the switch is there, and off', page => page.loudSwitch === 'false' && page.alerts.startsWith(`Alerts on this ${KIND}`), 10_000)
    command('loudSwitch')
    await shows('on, and it says that notifications are not allowed yet', page => page.loudSwitch === 'true' && page.alerts.includes(`aren’t allowed on this ${KIND} yet`), 10_000)
    screenshot('switch')
    command('holdWords')
    await shows('held for 5 s: the test counts answers', page => /App open: \d+ s of sound, [1-9]\d* answers/.test(page.alerts ?? ''), 60_000)
    screenshot('detector')
    command('tap', 'Done')
    await wait(10_000)
    await nursery[SECOND].call('setCry', true)
    await shows('the loud room says so, the other stays Live', page => page.rooms[1]?.status === 'Loud now' && page.rooms[0].status === 'Live' && page.rooms.every(room => !room.alert), 20_000)
    screenshot('loud')
    expect('and in the open app nothing else does', toldLoud().length === 0)
    await nursery[SECOND].call('setCry', false)
    await shows('and it is over', calm, 30_000)

    log('the app is closed and opened again')
    simctl('terminate', device, BUNDLE)
    await wait(3000)
    pages.length = 0
    launch()
    await shows('both rooms again', calm)
    command('openAlerts')
    await shows('the switch is still on', page => page.loudSwitch === 'true', 10_000)
    command('tap', 'Done')
    await wait(15_000)
    simctl('launch', device, 'com.apple.Preferences')
    await wait(3000)
    const at = Date.now()
    await nursery[SECOND].call('setCry', true)
    await tellsLoud('in the background', at, 3, 15, 'Second room is loud')
    simctl('launch', device, BUNDLE)
    await shows('opened: the room says so', page => page.rooms[1]?.status === 'Loud now', 10_000)
    await wait(1000)
    expect('and the notification is gone', !notifications()[loudId(SECOND)])
    command('tap', 'Second room')
    await shows('and on its own', page => page.rooms.length === 0 && page.text.includes('Loud now'), 30_000)
    screenshot('one')
  },
  async 'ring-page'() {
    const nursery = { [FIRST]: await openNursery(FIRST, { video: true }), [SECOND]: await openNursery(SECOND, { video: true }) }
    const heard = page => page.summary === 'Hearing First room and Second room'
    const reopen = async extra => {
      simctl('terminate', device, BUNDLE)
      await wait(3000)
      pages.length = 0
      launch(extra)
    }
    await shows('refused: says so, once', page => heard(page) && page.nobody?.includes('Notifications are off') && !page.text.includes("RiseLight's notifications are off"))
    screenshot('two')
    command('tap', 'First room')
    await shows('and with one room', page => page.rooms.length === 0 && page.nobody?.includes('Notifications are off'), 20_000)
    await wait(3000)
    screenshot('one')
    command('tap', 'Allow notifications')
    await wait(6000)
    screenshot('settings')
    simctl('launch', device, BUNDLE)
    await wait(3000)
    command('ring')
    await shows('turned on: nothing left to say', page => page.ring === 'true' && page.nobody === null, 10_000)
    await wait(2000)
    screenshot('on')

    log("iOS clears the page's storage, and the app is opened again")
    command('forget')
    await wait(2000)
    await reopen(REFUSE)
    await shows('still on', page => page.ring === 'true' && page.nobody === null && page.text.includes('Live'))
    await wait(10_000)
    simctl('launch', device, 'com.apple.Preferences')
    await wait(3000)
    for (const room of [FIRST, SECOND]) await nursery[room].call('setSending', false)
    await rings('in the background', Date.now())
    for (const room of [FIRST, SECOND]) await nursery[room].call('setSending', true)
    simctl('launch', device, BUNDLE)
    await goesSilent('sound back')
    command('ring')
    await wait(2000)
    // Last: iOS's question stays on the screen from here on.
    await reopen({ SIMCTL_CHILD_ALARM_CHECK_ASK: '1' })
    await shows('unanswered and off: says that nothing would alert anyone', page => page.ring === 'false' && page.nobody?.includes('aren’t allowed on this device yet'))
    screenshot('unanswered')
  },
  // iOS's notification service answers nothing, as it may for minutes after the
  // phone started, while the app is opened and the rooms are silent.
  async 'held-notifications'() {
    const nursery = { [FIRST]: await openNursery(FIRST), [SECOND]: await openNursery(SECOND) }
    command('open', '/monitor/')
    await shows('opens on both rooms, both heard', page => page.summary === 'Hearing First room and Second room')
    command('ring')
    await shows('the ring is on', page => page.ring === 'true', 10_000)
    await wait(2000)
    const service = serviceNamed('usernotificationsd')
    const hold = on => process.kill(service, on ? 'SIGSTOP' : 'SIGCONT')
    cleanup.push(() => { try { hold(false) } catch {} })
    const reopen = async (what, ready, ...drops) => {
      simctl('terminate', device, BUNDLE)
      for (const room of [FIRST, SECOND]) await nursery[room].call('setSending', false)
      hold(true)
      const seen = events().length
      pages.length = 0
      joins = 0
      launch()
      const from = Date.now()
      await shows(`${what}, service held: the app opens`, page => page.text !== '', 15_000)
      command('open', '/monitor/')
      await shows(`${what}: the monitor starts`, page => ready(page) && joins > 0, 10_000)
      const monitoring = Date.now()
      // The page sent the setting before the app was closed, and not again.
      await rings(what, monitoring, 112)
      screenshot(drops.length > 1 ? 'two' : 'one')
      // Notifications aren't kept while the app is on screen.
      simctl('launch', device, 'com.apple.Preferences')
      await wait(Math.max(5000, 60_000 - (Date.now() - from)))
      expect(`${what}: the service said nothing all along`, !events().slice(seen).some(event => event.delivered))
      hold(false)
      await wait(10_000)
      const up = events().slice(seen).findLast(event => event.delivered)?.delivered ?? []
      expect(`${what}, service back: the alarm's notification is up, not taken down by the older clear`, drops.every(id => up.includes(id)), JSON.stringify(up))
      const order = events().slice(seen).filter(event => drops.includes(event.posted) || drops.includes(event.removed)).map(event => event.posted ? 'posted' : 'removed')
      expect(`${what}: nothing after the alarm took it down`, order.at(-1) === 'posted', order.join())
      for (const room of [FIRST, SECOND]) await nursery[room].call('setSending', true)
      simctl('launch', device, BUNDLE)
    }
    await reopen('two rooms', page => page.rooms.length === 2, dropId(FIRST), dropId(SECOND))
    await shows('both back', page => page.summary === 'Hearing First room and Second room', 130_000)
    command('tap', 'First room')
    await shows('one room', page => page.rooms.length === 0 && page.offersTwo, 20_000)
    await wait(5000)
    await reopen('one room', page => page.offersTwo, 'riselight-monitor-drop')

    log('the same with the ring off')
    command('ring')
    await wait(2000)
    simctl('terminate', device, BUNDLE)
    hold(true)
    pages.length = 0
    launch()
    command('open', '/monitor/')
    const unsaid = page => Boolean(page.nobody?.includes('iOS hasn’t said yet'))
    await shows('ring off, service held: says that nothing may alert anyone', page => page.ring === 'false' && unsaid(page), 30_000)
    screenshot('unsaid')
    hold(false)
    await shows('service back: no longer', page => page.ring === 'false' && !unsaid(page), 30_000)
    await staysSilent('never turned on', Date.now() + 1000)
  },
  // The parent stops listening during an alarm, while iOS's notification service
  // answers nothing: the warning must not stay. Without a second go it did in
  // about two of three tries, hence four.
  async 'held-stop'() {
    const nursery = await openNursery(FIRST)
    await openNursery(SECOND)
    const service = serviceNamed('usernotificationsd')
    const hold = on => process.kill(service, on ? 'SIGSTOP' : 'SIGCONT')
    cleanup.push(() => { try { hold(false) } catch {} })
    for (let time = 1; time <= 4; time++) {
      await shows(`${time}: both heard`, page => page.summary === 'Hearing First room and Second room')
      await wait(5000)
      const seen = events().length
      const since = () => events().slice(seen)
      hold(true)
      await nursery.call('setSending', false)
      for (const from = Date.now(); !/^No sound from First room since/.test(pages.at(-1)?.rooms[0]?.alert ?? '') && Date.now() - from < GIVE_UP * 1000;) await wait(100)
      await wait(3000)
      command('stop', {})
      await wait(3000)
      hold(false)
      await wait(10_000)
      const up = since().findLast(event => event.delivered)?.delivered
      expect(`${time}: stopped during the alarm, service held: no warning stays`, since().some(event => event.posted === dropId(FIRST)) && up && !up.includes(dropId(FIRST)), JSON.stringify(up))
      await nursery.call('setSending', true)
      simctl('terminate', device, BUNDLE)
      pages.length = 0
      launch()
    }
  },
  // Another site can't be shown inside the app's page; its links open in Safari.
  async 'frames'() {
    await openNursery(FIRST)
    await openNursery(SECOND)
    await shows('both heard', page => page.summary === 'Hearing First room and Second room')
    const site = `http://localhost:${PORT}/outside`
    command('frame', `${site}?frame`)
    command('frame', 'data:text/html,other')
    command('frame', '/icons/icon-192.png')
    await wait(6000)
    const shown = asked => frames.find(frame => frame.asked === asked)?.shows
    expect("another site's frame is refused", !outside.length && shown(`${site}?frame`) === 'about:blank', JSON.stringify([outside, frames]))
    expect('and so is a made-up one', shown('data:text/html,other') === 'about:blank', shown('data:text/html,other'))
    expect("the app's own frame isn't", shown('/icons/icon-192.png')?.endsWith('://localhost/icons/icon-192.png'), shown('/icons/icon-192.png'))
    command('link', `${site}?link`)
    await wait(8000)
    expect('a link opens in Safari', outside.some(({ what, safari }) => what === 'link' && safari) && outside.every(({ safari }) => safari), JSON.stringify(outside))
    simctl('launch', device, BUNDLE)
    pages.length = 0
    await shows("the app's page is still there, both heard", page => page.summary === 'Hearing First room and Second room')
    command('open', '/join/')
    await shows('the page for invitations opens', page => page.path.startsWith('/join') && page.text !== '', 15_000)
  },
  // Safari's check for fraudulent websites answers nothing, as it may for minutes
  // on a new device. WebKit then holds back every prompt(), and Capacitor's
  // first script begins with one.
  async 'held-website-check'() {
    await openNursery(FIRST)
    await openNursery(SECOND)
    await shows('opens on both rooms, both heard', page => page.summary === 'Hearing First room and Second room', 180_000)
    simctl('terminate', device, BUNDLE)
    const held = new Set()
    cleanup.push(() => { for (const service of held) try { process.kill(service, 'SIGCONT') } catch {} })
    const hold = () => {
      const service = serviceNamed('Safari.SafeBrowsing.Service')
      if (service && !held.has(service)) { process.kill(service, 'SIGSTOP'); held.add(service) }
    }
    hold()
    pages.length = 0
    launch()
    const from = Date.now()
    while (Date.now() - from < 30_000 && !pages.length) { hold(); await wait(20) }
    expect('service held: the app opens within 10 s', pages.length > 0 && Date.now() - from < 10_000, `${pages.length ? `after ${((Date.now() - from) / 1000).toFixed(1)} s` : 'not in 30 s'}, ${held.size ? 'service held' : 'the service was never asked'}`)
    await shows('and both rooms are heard', page => page.summary === 'Hearing First room and Second room', 30_000)
  },
  async 'two-rooms-quiet'() {
    const nursery = await startBoth({ dtx: Boolean(process.env.DTX), level: -20 })
    await nursery[FIRST].call('setLevel', QUIET)
    await nursery[SECOND].call('setLevel', QUIET)
    const total = Number(minutes) * 60_000
    const from = Date.now()
    await wait(total / 2)
    undisturbed(`${minutes / 2} minutes, app open`, FIRST, from)
    undisturbed(`${minutes / 2} minutes, app open`, SECOND, from)
    simctl('launch', device, 'com.apple.Preferences')
    log('app in the background')
    await wait(total / 2)
    expect(`${minutes / 2} minutes in the background: no alarm in either room`, !alarmLog() && !warnings(), alarmLog())
    await nursery[SECOND].call('setSending', false)
    await loggedAlarm(SECOND, Date.now(), 28, 38, 'and the alarm still works')
    await alarmsUp('one lost at the end', SECOND)
  },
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
  // LiveKit's signalling ends and is resumed, as when reception is weak. The phone asked
  // only for the sound, and must not be sent the picture afterwards.
  async 'quick-reconnect'() {
    const nursery = await openNursery(FIRST)
    await nursery.call('showPicture', 'A picture', true)
    start(FIRST, 'First room')
    await hearing()
    await wait(5000)
    /** What arrives on this phone, over ten seconds. */
    const rate = async () => {
      const from = Date.now()
      await wait(10_000)
      const counts = events().filter(event => event.received !== undefined && event.at >= from)
      const [first, last] = [counts[0], counts.at(-1)]
      return (last.received - first.received) * 8 / (last.at - first.at) / 1000
    }
    const sound = await rate()
    log(`sound alone: ${sound.toFixed(3)} Mbit/s`)
    const soundOnly = async what => {
      const now = await rate()
      expect(`${what}: the sound alone`, latest().nurseryPresent && now > sound / 2 && now < sound * 1.5, `${now.toFixed(3)} Mbit/s, was ${sound.toFixed(3)}`)
    }
    const reconnect = async () => {
      const joined = joins
      hangUp()
      await wait(5000)
      expect('resumed without asking our server', joins === joined && latest().state === 'connected', JSON.stringify(latest()))
    }
    await reconnect()
    await soundOnly('after a quick reconnect')
    await nursery.call('showPicture', 'Another picture', true)
    await wait(3000)
    await reconnect()
    await soundOnly('after a new picture and another one')
    // Published while the phone can't be told.
    reception(false)
    await nursery.call('showPicture', 'A third picture', true)
    await wait(3000)
    reception(true)
    hangUp()
    await wait(8000)
    await soundOnly('with a picture from meanwhile')
    // The first try to resume fails, so LiveKit joins afresh by itself.
    goneSince = Date.now()
    hangUp()
    await wait(12_000)
    goneSince = null
    await until(status => status.state === 'connected' && status.nurseryPresent, 40_000)
    await wait(5000)
    await reconnect()
    await soundOnly('after joining afresh and a quick reconnect')
  },
  // Away from home, with reception that goes and comes back while iOS says nothing of it.
  async 'direct-reception'() {
    const nursery = await openNursery(FIRST)
    start(FIRST, 'First room')
    await onDirect('at home', undefined, 60_000)
    leaveHome(true)
    await onLiveKit('away from home')
    await wait(20_000)
    const tokens = from => calls.filter(({ at, path, lost }) => at >= from && path === '/media-token' && !lost).length
    const heardWithin = async (what, limit) => {
      const back = Date.now()
      const at = await until(status => status.nurseryPresent && !status.alerting, 120_000)
      expect(`${what}: heard within ${limit} s`, at !== null && at - back <= limit * 1000, at === null ? JSON.stringify(latest()) : `after ${seconds(at - back)}, ${tokens(back)} tokens`)
    }
    for (const [gone, limit] of [[10, 12], [60, 22], [600, 12]]) {
      const from = Date.now()
      reception(false)
      log(`no reception for ${gone} s`)
      if (gone > 30) {
        await alarms(`${gone} s`, from, 28, 38)
        await wait(1000)
        expect(`${gone} s: one notification`, notifications()['riselight-monitor-drop']?.level === 1, JSON.stringify(notifications()['riselight-monitor-drop']))
      }
      await wait(from + gone * 1000 - Date.now())
      const tries = calls.filter(({ at, path }) => at >= from && path === '/media-token').map(({ at }) => at)
      log('asked for a token after', JSON.stringify(tries.map(at => Math.round((at - from) / 1000))))
      // The worst moment for it to return: a try has just failed.
      if (gone === 600) for (let last = 0; Date.now() - last < 15_500 || Date.now() - last > 16_500; last = calls.findLast(({ path }) => path === '/media-token').at) await wait(100)
      reception(true)
      await heardWithin(`${gone} s`, limit)
      await wait(2000)
      expect(`${gone} s: no notification left, no ring`, !notifications()['riselight-monitor-drop'] && !alarmSounds())
      await wait(20_000)
    }
    log('reception comes and goes')
    let from = Date.now()
    for (let time = 0; time < 6; time++) {
      reception(false)
      await wait(20_000)
      reception(true)
      await wait(20_000)
    }
    expect('comes and goes: no more than a token each time', tokens(from) <= 7, `${tokens(from)}`)
    await heardWithin('and then stays', 22)
    await wait(20_000)

    log('back at home while it still tries')
    reception(false)
    await wait(90_000)
    leaveHome(false)
    reception(true)
    from = Date.now()
    await onDirect('back at home')
    log(`after ${seconds(Date.now() - from)}`)
    await quiet('back at home', 30_000)
  },
  // Home again while LiveKit still tries to get its connection back by itself, in vain.
  async 'direct-reception-home'() {
    await openNursery(FIRST)
    start(FIRST, 'First room')
    await onDirect('at home', undefined, 60_000)
    leaveHome(true)
    await onLiveKit('away from home')
    await wait(3000)
    isLiveKitRefused = true
    cutRoom(FIRST, true)
    hangUp()
    expect('LiveKit reconnects by itself', await until(status => status.state === 'reconnecting', 15_000) !== null, JSON.stringify(latest()))
    const joined = joins
    leaveHome(false)
    const at = await until(status => status.direct === true, 40_000)
    expect('back at home: direct, while LiveKit still tries', at !== null && joins === joined, `${joins - joined} new tokens`)
    await wait(2000)
    expect('and the app says that it plays', latest().state === 'connected' && latest().nurseryPresent, JSON.stringify(latest()))
    await quiet('back at home', 40_000)
  },
  // Our server hangs, but the line to the connection service shows that the network works.
  async 'direct-unanswered'() {
    await openNursery(FIRST)
    start(FIRST, 'First room')
    await onDirect('at home', undefined, 60_000)
    leaveHome(true)
    await onLiveKit('away from home')
    await wait(3000)
    isServerHanging = true
    isLiveKitRefused = true
    cutRoom(FIRST, true)
    hangUp()
    const from = Date.now()
    while (!asked('/media-token', from) && Date.now() - from < 150_000) await wait(500)
    const first = Date.now()
    await wait(300_000)
    const tries = calls.filter(({ at, path }) => at >= from && path === '/media-token').map(({ at }) => Math.round((at - first) / 1000))
    expect('asks less and less often', tries.length >= 5 && tries.length <= 14, JSON.stringify(tries))
    isServerHanging = false
    isLiveKitRefused = false
    cutRoom(FIRST, false)
    const back = Date.now()
    // A try that gets no answer takes 15 s, and the longest wait after it is 10 s.
    const at = await until(status => !status.alerting && status.nurseryPresent, 30_000)
    expect('server back: heard within 30 s', at !== null, at === null ? '' : `after ${seconds(at - back)}`)
  },
  // The nearest thing to a locked phone here: another app is open. Its page is frozen, so
  // only the notifications tell.
  async 'direct-reception-background'() {
    command('setBackgroundAudio', { enabled: true })
    await openNursery(FIRST)
    start(FIRST, 'First room')
    await onDirect('at home', undefined, 60_000)
    leaveHome(true)
    await onLiveKit('away from home')
    await wait(20_000)
    simctl('launch', device, 'com.apple.Preferences')
    await wait(10_000)
    for (const [gone, limit] of [[10, 0], [60, 25]]) {
      const from = Date.now()
      const before = events().length
      const drops = key => events().slice(before).find(event => event[key] === 'riselight-monitor-drop')
      reception(false)
      log(`no reception for ${gone} s, in the background`)
      await wait(gone * 1000)
      reception(true)
      const back = Date.now()
      if (!limit) {
        await wait(25_000)
        expect(`${gone} s: no notification`, !drops('posted'))
        continue
      }
      const told = drops('posted')
      const took = told && (told.at - from) / 1000
      expect(`${gone} s: a notification after 28 to 38 s, and no ring`, took >= 28 && took <= 38 && !alarmSounds(), told ? `after ${took.toFixed(1)} s: ${told.title} | ${told.body}` : 'none')
      while (!drops('removed') && Date.now() - back < 120_000) await wait(100)
      const gave = drops('removed')
      expect(`${gone} s: which goes within ${limit} s of reception`, gave && gave.at >= back && gave.at - back <= limit * 1000, gave ? `after ${seconds(gave.at - back)}` : 'stays')
      await wait(20_000)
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
  await notificationsReady()
  launch(check === 'ring-page' ? REFUSE : {})
  await CHECKS[check]()
  const logged = alarmLog()
  if (logged) log(`app log:\n${logged}`)
  if (direct) log(`direct stopped:\n${simctl('spawn', device, 'log', 'show', '--last', `${Math.ceil((Date.now() - began) / 1000)}s`, '--style', 'compact', '--predicate', 'subsystem == "com.riselight.app" AND eventMessage BEGINSWITH "Direct sound stopped"')}`)
} catch (error) {
  results.push(false)
  log('FAIL', error.stack, JSON.stringify(latest()))
} finally {
  if (process.env.SHOTS && existsSync(`${dropFlag}-log`)) cpSync(`${dropFlag}-log`, join(process.env.SHOTS, `alarm-${check}-events.jsonl`))
  // Off first: the alarm plays on this Mac's speakers.
  command('stop', {})
  await wait(600)
  for (const undo of cleanup.reverse()) await undo()
}
log(results.every(Boolean) ? 'ALL PASSED' : 'FAILED')
process.exit(results.every(Boolean) ? 0 : 1)
