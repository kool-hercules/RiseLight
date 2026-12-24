// Who can open a direct stream, and what ends one, with the iPad online and not.
import { eventsOf, pair, playing, start, wait } from './harness.mjs'

const port = Number(process.argv[2] ?? 18600)
const closed = async (nursery, at, reason) => { const e = (await eventsOf(nursery)).find(e => e.name === 'direct-closed' && e.reason === reason && e.at >= at); return e ? e.at - at : null }
const socket = { signal: 'socket' }

const scenarios = {
  refusals: async kit => {
    const { nursery, parent } = await pair(kit, 'home', { ...socket, direct: '0' })
    const stranger = await kit.device('stranger', 'parent', 'other-family')
    const other = await kit.device('home-phone2', 'parent', 'home')
    const ask = (device, fingerprint) => fetch(`http://127.0.0.1:${kit.server.port}/direct`, { method: 'POST', body: JSON.stringify({ ...device, fingerprint }) }).then(r => r.json()).then(r => r.grant)
    const send = (name, grant) => parent.evaluate(async ({ name, grant }) => {
      const peer = new RTCPeerConnection(); peer.addTransceiver('audio', { direction: 'recvonly' }); await peer.setLocalDescription()
      const sdp = peer.localDescription.sdp
      const fingerprint = sdp.match(/fingerprint:sha-256 (\S+)/)[1]
      window.demo.sendRaw({ type: 'offer', session: name, sdp, grant: grant.replace?.('OWN', '') ?? grant })
      return fingerprint
    }, { name, grant })
    await send('forged', 'e30.AAAA')
    await send('no-grant', 'undefined')
    await send('other-family', await ask(stranger, 'AA'))
    await send('someone-elses', await ask(other, 'AA'))
    await send('other-certificate', await ask((await parent.evaluate(() => { const q = new URLSearchParams(location.search); return { id: q.get('id'), secret: q.get('secret') } })), 'AA'))
    await wait(500)
    const refused = (await eventsOf(nursery)).filter(e => e.name === 'direct-refused').map(e => e.reason)
    return { refused, opened: await nursery.evaluate(() => window.demo.peers.size) }
  },
  removedOnline: async kit => {
    const { nursery, parent } = await pair(kit, 'removed')
    const keep = await kit.device('removed-keeps', 'parent', 'removed')
    const stays = await kit.open(await kit.browser(), 'parent', keep, {})
    await Promise.all([playing(parent, 'direct'), playing(stays, 'direct')])
    const at = Date.now()
    await kit.post('/admin/revoke', { id: 'removed-phone' })
    await wait(6000)
    const stopped = (await eventsOf(parent)).find(e => e.name === 'stopped')
    if (process.env.EVENTS) console.log((await eventsOf(stays)).map(e => ({ ...e, at: e.at - at })), (await eventsOf(nursery)).map(e => ({ ...e, at: e.at - at })))
    return { cutAfterMs: await closed(nursery, at, 'access removed'), phoneToldAfterMs: stopped && stopped.at - at, otherPhoneStillDirect: await stays.evaluate(() => window.demo.chooser.active === 'direct' && window.demo.paths.direct.evidence.steadyFor(performance.now()) > 5000) }
  },
  sitterEndsWhileOffline: async kit => {
    const nursery = await kit.open(await kit.browser(), 'nursery', await kit.device('sitter-ipad', 'nursery', 'sitter'), {})
    await nursery.waitForFunction(() => window.demo.inLiveKit())
    const accessEndsAt = Date.now() + 30_000
    const phone = await kit.device('sitter-phone', 'parent', 'sitter', { accessEndsAt })
    const parent = await kit.open(await kit.browser(), 'parent', phone, {})
    await playing(parent, 'direct')
    kit.liveKit.kill(); kit.server.close()
    const offlineFor = accessEndsAt - Date.now()
    await wait(offlineFor + 2000)
    return { offlineBeforeEndMs: offlineFor, cutAfterEndMs: await closed(nursery, accessEndsAt - 50, 'grant ended') - 50 }
  },
  removedWhileOffline: async kit => {
    const { nursery, parent } = await pair(kit, 'offline')
    await playing(parent, 'direct')
    const at = Date.now()
    // The server knows; the iPad can't be told.
    await kit.post('/admin/revoke', { id: 'offline-phone', tellNursery: false })
    kit.liveKit.kill()
    // How soon depends on when LiveKit's client notices that its server is gone.
    await nursery.waitForFunction(() => window.demo.events.some(e => e.name === 'direct-closed'), null, { timeout: 40_000 }).catch(() => undefined)
    const reasons = (await eventsOf(nursery)).filter(e => e.at >= at)
    return { note: 'LiveKit gone, API still reachable', cutAfterMs: await closed(nursery, at, 'access removed'), events: reasons.map(e => e.name).slice(0, 4) }
  }
}
const only = process.argv[3]?.split(',') ?? Object.keys(scenarios)
await Promise.all(only.map(async (name, index) => {
  const kit = await start(port + index * 20)
  try { console.log(name, JSON.stringify(await scenarios[name](kit))) } catch (error) { console.log(name, 'FAILED', error.message); process.exitCode = 1 } finally { await kit.stop() }
}))
