// The iOS side in simulators: the nursery page in an iPad's WKWebView, a
// native iPhone parent, and a cut of the direct path.
// node measure/simulator.mjs <path to DirectWifiPrototype.app> [web]   ("web": a Mac browser as the nursery)
import { execFileSync, spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { judge, start, wait } from './harness.mjs'

const [app, nurseryKind = 'ipad'] = process.argv.slice(2)
const BUNDLE = 'com.riselight.prototype.DirectWifiPrototype'
const simctl = (...args) => execFileSync('xcrun', ['simctl', ...args], { encoding: 'utf8' }).trim()
const known = JSON.parse(simctl('list', 'devices', '-j')).devices
// Simulators of its own: never one somebody is using.
const boot = async (name, type) => {
  const found = Object.values(known).flat().find(device => device.name === name)
  const id = found?.udid ?? simctl('create', name, type)
  if (found?.state !== 'Booted') simctl('boot', id)
  simctl('bootstatus', id)
  simctl('install', id, app)
  return id
}
const launch = (device, args) => {
  const events = []
  const child = spawn('xcrun', ['simctl', 'launch', '--console-pty', '--terminate-running-process', device, BUNDLE, ...args])
  createInterface({ input: child.stdout }).on('line', line => {
    const at = line.indexOf('EVENT ')
    if (at >= 0) try { events.push(JSON.parse(line.slice(at + 6))) } catch {}
  })
  return { events, stop: () => { try { simctl('terminate', device, BUNDLE) } catch {} child.kill() } }
}
const until = async (check, what, ms = 30_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await wait(50)) { const found = check(); if (found) return found }
  throw new Error(`timed out waiting for ${what}`)
}

const kit = await start(17970)
const running = []
try {
  const [iphone, ipad] = await Promise.all([boot('direct-wifi-iphone', 'iPhone 17'), nurseryKind === 'ipad' ? boot('direct-wifi-ipad', 'iPad (A16)') : null])
  const common = ['-server', `${kit.server.host}:${kit.server.port}`, '-code', kit.server.code]
  if (ipad) running.push(launch(ipad, ['-role', 'nursery', ...common]))
  else await kit.open(await kit.browser(), 'nursery', await kit.device('mac-ipad', 'nursery', 'ios'), {})
  await wait(4000)
  const began = Date.now()
  const phone = launch(iphone, ['-role', 'parent', ...common, '-relay', '1', '-silent', '1', '-hold', '2'])
  running.push(phone)
  const { events } = phone
  const last = name => events.findLast(event => event.name === name)
  const measure = async (from, to) => {
    await until(() => last('heard')?.at > to + 1300, 'what was heard')
    const samples = events.filter(e => e.name === 'heard').flatMap(e => e.samples).map(([at, slot]) => ({ at, slot })).sort((a, b) => a.at - b.at)
    return judge(samples, from, to)
  }
  try {
    const direct = await until(() => events.find(e => e.name === 'path' && e.to === 'direct'), 'direct')
    const sound = events.find(e => e.name === 'path')
    console.log('started', JSON.stringify({ firstSoundMs: sound.at - began, on: sound.to, directMs: direct.at - began }))
    await wait(4000)
    console.log('steady', JSON.stringify(await measure(Date.now() - 3000, Date.now() - 500)))

    if (process.env.BACKGROUND) {
      simctl('launch', iphone, 'com.apple.Preferences')
      const from = Date.now() + 1000
      await wait(20_000)
      const to = Date.now()
      simctl('launch', iphone, BUNDLE)
      await wait(1000)
      console.log('background, 19 s', JSON.stringify(await measure(from, to)))
    }

    for (let round = 0; round < Number(process.env.ROUNDS ?? 3); round++) {
      const { session } = last('direct-offer')
      const cutAt = Date.now()
      await kit.post('/admin/relay', { session, cut: true })
      const left = await until(() => events.find(e => e.name === 'path' && e.to === 'livekit' && e.at > cutAt), 'LiveKit')
      await wait(3000)
      // Decoded buffers in the last full second before the stream is closed,
      // with no packet having arrived for a while.
      const cutBeats = events.filter(e => e.name === 'heard' && e.at > cutAt + 800 && e.at < cutAt + 3800)
      const buffersWithoutPackets = cutBeats.length > 1 ? cutBeats.at(-1).directBuffers - cutBeats[0].directBuffers : null
      const { missedMs, silenceMs } = await measure(cutAt, cutAt + 2500)
      const back = await until(() => events.find(e => e.name === 'path' && e.to === 'direct' && e.at > cutAt), 'direct again')
      await wait(2000)
      const up = await measure(back.at - 500, back.at + 800)
      console.log('cut', JSON.stringify({ switchedAfterMs: left.at - cutAt, missedMs, silenceMs, buffersWithoutPackets, returnMissedMs: up.missedMs, returnSilenceMs: up.silenceMs }))
    }

    if (process.env.OUTAGE) {
      await wait(2000)
      const downAt = Date.now()
      kit.liveKit.kill()
      await wait(12_000)
      console.log('LiveKit gone, 10 s', JSON.stringify(await measure(downAt, downAt + 10_000)))
      const { session } = last('direct-offer')
      const cutAt = Date.now()
      await kit.post('/admin/relay', { session, cut: true })
      const alarm = await until(() => events.find(e => e.name === 'alarm' && e.at > cutAt), 'the alarm', 45_000)
      const backAt = Date.now()
      await kit.liveKit.start()
      const cleared = await until(() => events.find(e => e.name === 'cleared' && e.at > backAt), 'sound again', 45_000)
      console.log('both gone', JSON.stringify({ alarmAfterMs: alarm.at - cutAt, clearedAfterReturnMs: cleared.at - backAt }))
    }
  } catch (error) { console.log('FAILED', error.message, JSON.stringify(events.filter(e => e.name !== 'heard').slice(-25))) }
  simctl('io', iphone, 'screenshot', join(tmpdir(), 'direct-wifi-iphone.png'))
  if (ipad) simctl('io', ipad, 'screenshot', join(tmpdir(), 'direct-wifi-ipad.png'))
} finally { running.forEach(r => r.stop()); await kit.stop() }
