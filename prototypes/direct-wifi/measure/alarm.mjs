// One alarm for both paths: a quiet room, a dead microphone, a stream that is
// connected but silent, an internet outage, and losing both paths.
import { cutter, eventsOf, missed, pair, playing, start, wait } from './harness.mjs'

const port = Number(process.argv[2] ?? 18400)
const since = async (page, name, at) => { const e = (await eventsOf(page)).find(e => e.name === name && e.at >= at); return e ? e.at - at : null }
const lowest = (page, from) => page.evaluate(from => Math.round(20 * Math.log10(Math.max(1e-9, ...window.demo.heard.filter(h => h.at > from).map(h => h.rms)))), from)

const scenarios = {
  quietRoom: async kit => {
    const { nursery, parent } = await pair(kit, 'quiet')
    await playing(parent, 'direct')
    await nursery.evaluate(() => window.demo.sound('quiet'))
    const at = Date.now()
    await wait(45_000)
    return { seconds: 45, alarmAfterMs: await since(parent, 'alarm', at), loudestHeardDbfs: await lowest(parent, at + 2000), reported: await nursery.evaluate(() => window.demo.micReport()) }
  },
  deadMicrophone: async kit => {
    const { nursery, parent } = await pair(kit, 'dead')
    await playing(parent, 'direct')
    await nursery.evaluate(() => window.demo.sound('zero'))
    const at = Date.now()
    await wait(43_000)
    return { alarmAfterMs: await since(parent, 'alarm', at), directStillReceiving: await parent.evaluate(() => window.demo.paths.direct.evidence.fresh(performance.now())), ice: await parent.evaluate(() => window.demo.state()), loudestHeardDbfs: await lowest(parent, at + 2000) }
  },
  connectedButSilent: async kit => {
    const { nursery, parent } = await pair(kit, 'silent')
    await playing(parent, 'direct')
    const at = Date.now()
    await nursery.evaluate(() => window.demo.muteDirect())
    await wait(2500)
    const ice = await parent.evaluate(() => window.demo.state())
    await wait(1500)
    return { switchedAfterMs: await since(parent, 'path', at), iceMeanwhile: ice, ...await missed(parent, at, at + 3000) }
  },
  internetOutage: async kit => {
    const { parent } = await pair(kit, 'outage')
    await playing(parent, 'direct')
    const at = Date.now()
    kit.liveKit.kill()
    kit.server.close()
    await wait(40_000)
    return { seconds: 40, playing: await parent.evaluate(() => window.demo.chooser.active), alarmAfterMs: await since(parent, 'alarm', at), ...await missed(parent, at, at + 39_000) }
  },
  bothPathsLost: async kit => {
    const { parent } = await pair(kit, 'both', { relay: '1' })
    await playing(parent, 'direct')
    const at = await cutter(kit, parent)(true)
    kit.liveKit.kill()
    let state
    // The page would open a new relay and recover: keep that shut as well.
    for (let i = 0; i < 33; i++) { await cutter(kit, parent)(true).catch(() => undefined); if (i === 3) state = await parent.evaluate(() => window.demo.state()); await wait(1000) }
    const alarmAfterMs = await since(parent, 'alarm', at)
    const back = Date.now()
    await kit.liveKit.start()
    await parent.waitForFunction(() => !window.demo.alarm.alerting, null, { timeout: 25_000 })
    return { alarmAfterMs, ice3sAfterCut: state, clearedAfterReturnMs: Date.now() - back }
  }
}

const only = process.argv[3]?.split(',') ?? Object.keys(scenarios)
await Promise.all(only.map(async (name, index) => {
  const kit = await start(port + index * 20)
  try { console.log(name, JSON.stringify(await scenarios[name](kit))) } catch (error) { console.log(name, 'FAILED', error.message); process.exitCode = 1 } finally { await kit.stop() }
}))
