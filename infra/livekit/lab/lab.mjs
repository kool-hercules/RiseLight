// Starts and stops the lab, and the helpers the tests share. See README.md.
//   node infra/livekit/lab/lab.mjs up | down
import { execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync, writeSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from '@playwright/test'
import pg from 'pg'
import { migrate } from '../../../scripts/lib/migrations.mjs'

const here = dirname(fileURLToPath(import.meta.url))
export const tmp = join(here, 'tmp')
export const repo = resolve(here, '../../..')
export const APP = 'http://localhost:4310'
export const LIVEKIT_URL = 'wss://live.lab.test'
export const sleep = ms => new Promise(done => setTimeout(done, ms))
export const run = (command, args, options = {}) => execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...options }).trim()

const envFile = join(tmp, 'lab.env')
export const compose = (...args) => run('docker', ['compose', '--env-file', envFile, '-f', join(here, '../compose.yaml'), '-f', join(here, 'compose.lab.yaml'), ...args])

/** The throwaway key pair, made on the first `up`. */
export const keys = () => Object.fromEntries(readFileSync(envFile, 'utf8').trim().split('\n').map(line => line.split(/=(.*)/s).slice(0, 2)))

/** A dark, noisy, slightly moving room: as hard to compress as a real night camera. */
const nightVideo = file => {
  const [width, height, frames] = [1280, 720, 60]
  const out = openSync(file, 'w')
  writeSync(out, `YUV4MPEG2 W${width} H${height} F15:1 Ip A1:1 C420jpeg\n`)
  const noise = randomBytes(width * height * 2)
  for (let frame = 0; frame < frames; frame++) {
    const luma = Buffer.alloc(width * height)
    const start = randomBytes(4).readUInt32LE() % (width * height)
    const babyX = 600 + Math.round(30 * Math.sin(frame / frames * 2 * Math.PI))
    for (let y = 0, i = 0; y < height; y++) {
      for (let x = 0; x < width; x++, i++) {
        const baby = ((x - babyX) / 160) ** 2 + ((y - 400) / 90) ** 2 < 1
        const bars = y > 250 && x % 80 < 10
        luma[i] = 28 + (x >> 6) + (baby ? 40 : 0) + (bars ? 22 : 0) + (noise[start + i] % 15)
      }
    }
    writeSync(out, 'FRAME\n')
    writeSync(out, luma)
    writeSync(out, Buffer.alloc(width * height / 2, 128))
  }
  closeSync(out)
}

/** A quiet room: fan-like noise, with a cry every ten seconds. */
const nightSound = file => {
  const rate = 48_000
  const count = rate * 20
  const wav = Buffer.alloc(44 + count * 2)
  wav.write('RIFF', 0); wav.writeUInt32LE(36 + count * 2, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(rate, 24); wav.writeUInt32LE(rate * 2, 28)
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(count * 2, 40)
  let fan = 0
  for (let i = 0; i < count; i++) {
    fan = fan * 0.95 + (Math.random() * 2 - 1) * 0.05
    const second = i / rate % 10
    const cry = second < 1.5 ? 0.25 * Math.sin(2 * Math.PI * (430 + 40 * Math.sin(second * 9)) * i / rate) * Math.sin(Math.PI * second / 1.5) : 0
    wav.writeInt16LE(Math.round(32767 * Math.max(-1, Math.min(1, fan * 0.4 + cry))), 44 + i * 2)
  }
  writeFileSync(file, wav)
}

const up = async () => {
  if (!existsSync(join(repo, '.output/public/_headers'))) throw new Error('Build the app first: LIVEKIT_URL=wss://live.lab.test npm run generate')
  mkdirSync(join(tmp, 'caddy'), { recursive: true })
  if (!existsSync(envFile)) {
    writeFileSync(envFile, [
      'LIVEKIT_DOMAIN=live.lab.test', 'TURN_DOMAIN=turn.lab.test', 'TLS_ISSUER=internal', 'USE_EXTERNAL_IP=false',
      'TURN_ALLOW_PRIVATE_PEERS=["10.77.0.0/24"]',
      `LIVEKIT_API_KEY=lab${randomBytes(6).toString('hex')}`, `LIVEKIT_API_SECRET=${randomBytes(32).toString('hex')}`
    ].join('\n') + '\n', { mode: 0o600 })
  }
  if (!existsSync(join(tmp, 'night.y4m'))) nightVideo(join(tmp, 'night.y4m'))
  if (!existsSync(join(tmp, 'night.wav'))) nightSound(join(tmp, 'night.wav'))
  const bundle = (from, to, ...options) => run(join(repo, 'node_modules/.bin/esbuild'), [join(here, from), '--bundle', `--outfile=${join(tmp, to)}`, ...options])
  bundle('api.ts', 'api.mjs', '--platform=node', '--format=esm', "--banner:js=import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);")
  bundle('tampered.ts', 'tampered.js', '--format=iife')
  compose('up', '-d', '--build', 'postgres')
  for (let attempt = 0; ; attempt++) {
    const client = new pg.Client({ connectionString: 'postgres://postgres:lab@127.0.0.1:54329/lab' })
    try {
      await client.connect()
      await migrate(client)
      await client.end()
      break
    } catch (error) {
      if (attempt > 30) throw error
      await sleep(1000)
    }
  }
  compose('up', '-d', '--build')
  for (let attempt = 0; ; attempt++) {
    const ready = await fetch(`${APP}/monitor/`).then(answer => answer.ok, () => false)
    if (ready && ['home', 'hotel'].every(name => compose('logs', name).includes('browser ready'))) break
    if (attempt > 60) throw new Error('The lab app did not start')
    await sleep(1000)
  }
  console.log('Lab is up.')
}

let pool
export const sql = async (text, params = []) => {
  pool ??= new pg.Pool({ connectionString: 'postgres://postgres:lab@127.0.0.1:54329/lab' })
  return (await pool.query(text, params)).rows
}
export const done = async () => { await pool?.end() }

export const api = async (path, device, body, method = body === undefined ? 'GET' : 'POST', extra = {}) => {
  const answer = await fetch(`${APP}${path}`, {
    method,
    headers: {
      'x-riselight-client': 'riselight-web; api=2', 'content-type': 'application/json',
      ...(device ? { authorization: `Device ${device.deviceId}.${device.secret}` } : {}), ...extra
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  })
  return { status: answer.status, body: await answer.json() }
}

export const newNursery = async name => (await api('/monitor-bootstrap', null, { displayName: name })).body.credential

/** A paired phone, straight into the database: pairing itself has its own tests. */
export const addPhone = async (nursery, role, expiresAt = null) => {
  const [member] = await sql('insert into members (household_id, display_name, access_role, access_expires_at) values ($1, $2, $3, $4) returning id', [nursery.householdId, role, role, expiresAt])
  const secret = randomBytes(32).toString('base64url')
  const pepper = 'throwaway-lab-pepper-throwaway-lab-pepper'
  const { createHmac } = await import('node:crypto')
  const [device] = await sql(
    `insert into devices (household_id, monitor_id, member_id, display_name, kind, credential_hash) values ($1, $2, $3, $4, 'member', $5) returning id`,
    [nursery.householdId, nursery.monitorId, member.id, `${role} phone`, createHmac('sha256', pepper).update(secret).digest('hex')])
  return {
    deviceId: device.id, secret, role: role === 'owner' ? 'owner' : 'viewer', memberId: member.id,
    monitorId: nursery.monitorId, householdId: nursery.householdId, displayName: `${role} phone`
  }
}

/** Moves a second nursery into the owner's family with the app's own steps. */
export const joinFamily = async (nursery, owner, displayName) => {
  const { claim } = (await api('/nursery-claims', nursery, {})).body
  const { requestId } = (await api('/nursery-claims/redeem', owner, { claim, displayName })).body
  await api(`/nursery-claims/${requestId}`, nursery, { action: 'approve' })
  const decided = await api(`/nursery-claims/${requestId}`, owner, { action: 'approve' })
  if (decided.body.status !== 'approved') throw new Error(`Second nursery: ${JSON.stringify(decided)}`)
}

const browsers = new Map()
export const browser = async (where = 'home') => {
  if (!browsers.has(where)) {
    browsers.set(where, await chromium.connect(`ws://127.0.0.1:${where === 'home' ? 4399 : 4398}/lab`))
  }
  return browsers.get(where)
}
export const closeBrowsers = async () => { for (const open of browsers.values()) await open.close() }

// Watches every WebRTC connection in the page: what arrived, when, and how.
const probe = () => {
  const connections = new Set()
  const Original = window.RTCPeerConnection
  window.RTCPeerConnection = class extends Original {
    constructor(...options) {
      super(...options)
      connections.add(this)
    }
  }
  const lab = window.lab = { samples: [], routes: [] }
  setInterval(async () => {
    const sample = { at: Date.now(), audioIn: 0, videoIn: 0, frames: 0, out: 0, videoOut: 0, height: 0, live: 0 }
    const routes = new Set()
    for (const connection of connections) {
      if (connection.connectionState === 'closed') { connections.delete(connection); continue }
      if (connection.connectionState !== 'connected') continue
      sample.live++
      const report = await connection.getStats()
      for (const entry of report.values()) {
        if (entry.type === 'inbound-rtp') {
          sample[`${entry.kind}In`] += entry.bytesReceived + entry.headerBytesReceived
          sample.frames += entry.framesDecoded ?? 0
          sample.height = Math.max(sample.height, entry.frameHeight ?? 0)
        }
        if (entry.type === 'outbound-rtp') {
          sample.out += entry.bytesSent + entry.headerBytesSent
          if (entry.kind === 'video') sample.videoOut += entry.bytesSent + entry.headerBytesSent
        }
        if (entry.type === 'transport' && entry.selectedCandidatePairId) {
          const pair = report.get(entry.selectedCandidatePairId)
          const local = report.get(pair?.localCandidateId)
          const remote = report.get(pair?.remoteCandidateId)
          if (local) routes.add([local.candidateType, local.relayProtocol ?? local.protocol, `to ${remote?.port}`].join(' '))
        }
      }
    }
    lab.samples.push(sample)
    lab.routes = [...routes]
  }, 100)
}

const phone = { viewport: { width: 393, height: 852 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true }
const opened = async (credential, path, settings, where) => {
  const app = where === 'home' ? APP : 'http://10.77.0.20:4310'
  const context = await (await browser(where)).newContext({ ...(settings ? { viewport: { width: 1180, height: 820 } } : phone), permissions: settings ? ['camera', 'microphone'] : [] })
  await context.addInitScript(probe)
  await context.addInitScript(([stored, chosen]) => {
    localStorage.setItem('riselight_riselight-monitor-credential-v1', stored)
    if (chosen) localStorage.setItem('nightlight-settings', chosen)
  }, [JSON.stringify(credential), settings && JSON.stringify(settings)])
  const page = await context.newPage()
  page.errors = []
  page.on('console', message => { if (message.type() === 'error') page.errors.push(message.text()) })
  await page.goto(`${app}${path}`)
  return page
}
/** The nursery iPad: the night light with Baby monitor on. */
export const openNursery = credential => opened(credential, '/', { version: 3, settings: { monitorEnabled: true } }, 'home')
/** A parent's phone on the monitor page. */
export const openParent = (credential, where = 'home') => opened(credential, '/monitor/', null, where)

export const latest = page => page.evaluate(() => window.lab.samples.at(-1))
export const samples = (page, since = 0) => page.evaluate(from => window.lab.samples.filter(sample => sample.at >= from), since)
export const routes = page => page.evaluate(() => window.lab.routes)
/** Resolves with the time (ms) `test(sample, first)` first held. */
export const until = async (page, what, test, limit = 60_000, since = Date.now()) => {
  while (Date.now() - since < limit) {
    const taken = await samples(page, since)
    const found = taken.find(sample => test(sample, taken[0]))
    if (found) return found.at - since
    await sleep(100)
  }
  throw new Error(`Timed out: ${what}`)
}
/** The longest stretch without new sound or picture, in ms. */
export const longestGap = (taken, key) => {
  let heard = taken[0].at
  let before = taken[0][key]
  let gap = 0
  for (const sample of taken) {
    // A new connection counts from zero again: a lower number is not news.
    if (sample[key] > before) {
      gap = Math.max(gap, sample.at - heard)
      heard = sample.at
    }
    before = sample[key]
  }
  return Math.max(gap, taken.at(-1).at - heard)
}
/** Average kbit/s of a counter over `seconds`. */
export const rate = async (page, key, seconds = 15) => {
  const from = await latest(page)
  await sleep(seconds * 1000)
  const to = await latest(page)
  return Math.round((to[key] - from[key]) * 8 / (to.at - from.at))
}

export const fingerprintOf = token => createHash('sha256').update(token).digest('hex').slice(0, 8)

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const command = process.argv[2]
  if (command === 'up') await up()
  else if (command === 'down') compose('down', '-v', '--remove-orphans')
  else {
    console.error('Usage: node infra/livekit/lab/lab.mjs up | down')
    process.exitCode = 1
  }
}
