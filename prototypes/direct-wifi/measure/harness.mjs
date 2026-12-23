import { execFileSync } from 'node:child_process'
import { chromium, webkit } from '@playwright/test'
import { startLiveKit } from '../livekit.mjs'
import { startServer } from '../server.mjs'

const FLAGS = ['--autoplay-policy=no-user-gesture-required', '--mute-audio', '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows']
const SLOT = 40
export const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
export const median = list => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)]

export const start = async port => {
  const liveKit = await startLiveKit({ port: port + 10 })
  const server = await startServer({ ...liveKit, port, liveKitPort: liveKit.port })
  const browsers = []
  const post = async (path, body) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', body: JSON.stringify({ code: server.code, ...body }) })
    if (!response.ok) throw new Error(`${path}: ${await response.text()}`)
    return response.json()
  }
  const browser = async (engine = 'chromium') => {
    const opened = engine === 'webkit' ? await webkit.launch() : await chromium.launch({ channel: 'chromium', args: FLAGS })
    browsers.push(opened)
    return opened
  }
  const open = async (host, page, device, options) => {
    const query = new URLSearchParams({ id: device.id, secret: device.secret, nursery: device.nurseryId, ...options })
    const context = await host.newContext()
    // As on the iPad: a page that may use the camera shows its real address,
    // while the parent's stays hidden behind an mDNS name.
    if (page === 'nursery' && host.browserType().name() === 'chromium') await context.grantPermissions(['camera', 'microphone'])
    const tab = await context.newPage()
    tab.on('pageerror', error => console.error(`[${device.id}]`, error.message))
    await tab.goto(`http://localhost:${port}/web/${page}.html?${query}`)
    await tab.waitForFunction(() => window.demo, null, { timeout: 15_000 })
    return tab
  }
  return {
    liveKit, server, post, browser, open,
    device: (id, kind, nurseryId, extra) => post('/admin/device', { id, kind, nurseryId, ...extra }),
    stop: async () => { await Promise.all(browsers.map(b => b.close().catch(() => undefined))); server.close(); liveKit.kill() }
  }
}

/** A nursery and one parent, each in a browser of its own. */
export const pair = async (kit, name, options = {}, { nurseryEngine, parentEngine } = {}) => {
  const [nurseryDevice, parentDevice] = await Promise.all([kit.device(`${name}-ipad`, 'nursery', name), kit.device(`${name}-phone`, 'parent', name)])
  const [a, b] = await Promise.all([kit.browser(nurseryEngine), kit.browser(parentEngine)])
  const nursery = await kit.open(a, 'nursery', nurseryDevice, options)
  if (options.standby !== 'cold') await nursery.waitForFunction(() => window.demo.inLiveKit(), null, { timeout: 15_000 })
  const parent = await kit.open(b, 'parent', parentDevice, options)
  return { nursery, parent, nurseryDevice, parentDevice, nurseryBrowser: a }
}

export const playing = (parent, path, timeout = 30_000) => parent.waitForFunction(p => window.demo.chooser.active === p && window.demo.paths[p].evidence.steadyFor(performance.now()) > 1500, path, { timeout }).catch(async error => {
  console.error(`never played ${path}`, await eventsOf(parent), await parent.evaluate(() => window.demo.state()))
  throw error
})
export const eventsOf = page => page.evaluate(() => window.demo.events)
export const cutter = (kit, parent) => async cut => {
  const session = await parent.evaluate(() => window.demo.session())
  await kit.post('/admin/relay', { session, cut })
  return Date.now()
}

/**
 * What the parent missed between two moments: nursery time never heard, and the
 * longest stretch with no nursery sound at all.
 */
export const missed = async (parent, from, to) => judge(await parent.evaluate(() => window.demo.heard), from, to)
export const judge = (all, from, to) => {
  const heard = all.filter(({ at }) => at >= from - 3000 && at <= to + 3000)
  const slots = new Set()
  let last = null
  let silence = 0
  const latencies = []
  for (const { at, slot } of heard) {
    if (slot < 0) continue
    // The latest moment this pitch was sent, before it was heard.
    const now = Math.floor(at / SLOT)
    const sent = now - ((now - slot) % 64 + 64) % 64
    slots.add(sent)
    latencies.push(at - sent * SLOT)
    if (last !== null && at >= from && last <= to) silence = Math.max(silence, at - last)
    last = at
  }
  let lost = 0
  for (let slot = Math.ceil(from / SLOT); slot < Math.floor(to / SLOT); slot++) if (!slots.has(slot)) lost++
  return { missedMs: lost * SLOT, silenceMs: silence, latencyMs: latencies.length ? median(latencies) : null }
}

/** Bits per second received, by kind, on the direct connection. */
export const directRate = async (page, seconds = 5) => {
  const read = () => page.evaluate(async () => {
    const result = { at: performance.now() }
    for (const stat of (await window.demo.peer().getStats()).values()) if (stat.type === 'inbound-rtp') result[stat.kind] = stat.bytesReceived + (stat.headerBytesReceived ?? 0)
    return result
  })
  const before = await read()
  await wait(seconds * 1000)
  const after = await read()
  const rate = kind => after[kind] === undefined ? undefined : Math.round((after[kind] - before[kind]) * 8 / (after.at - before.at))
  return { audioKbps: rate('audio'), videoKbps: rate('video') }
}

/** CPU of a browser and all its helpers, in percent of one core. */
export const cpuOf = async (marker, seconds = 5) => {
  const time = () => {
    const rows = execFileSync('ps', ['-axo', 'pid=,ppid=,cputime='], { encoding: 'utf8' }).trim().split('\n').map(row => row.trim().split(/\s+/))
    const tree = new Set([String(marker)])
    for (let grew = true; grew;) { grew = false; for (const [pid, parent] of rows) if (tree.has(parent) && !tree.has(pid)) { tree.add(pid); grew = true } }
    return rows.filter(([pid]) => tree.has(pid)).reduce((sum, [, , clock]) => sum + clock.split(/[:-]/).reduce((total, part) => total * 60 + Number(part), 0), 0)
  }
  const before = time()
  await wait(seconds * 1000)
  return Math.round((time() - before) / seconds * 100)
}
