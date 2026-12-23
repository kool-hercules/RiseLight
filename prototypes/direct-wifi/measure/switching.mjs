// The sound the parent misses when direct is cut without warning, and when it
// comes back. node measure/switching.mjs <hot|warm|cold> [rounds] [port]
import { cutter, eventsOf, missed, pair, playing, start, wait } from './harness.mjs'

const [standby = 'hot', rounds = '4', port = '18100', video = '0'] = process.argv.slice(2)
const kit = await start(Number(port))
try {
  // A fixed short hold, so that several rounds fit in a minute.
  const options = { relay: '1', standby, video, hold: '1500', ...(standby === 'cold' ? { signal: 'socket' } : {}) }
  const { nursery, parent } = await pair(kit, `switch-${standby}`, options)
  await playing(parent, 'direct')
  await parent.evaluate(() => { window.demo.chooser.maxHold = 1500; window.demo.chooser.hold = 1500 })
  const cut = cutter(kit, parent)
  for (let round = 0; round < Number(rounds); round++) {
    await wait(standby === 'cold' ? 3000 : 1500)
    const cutAt = await cut(true)
    await playing(parent, 'livekit')
    await wait(Math.max(0, cutAt + 4500 - Date.now()))
    const states = (await eventsOf(parent)).filter(e => e.name === 'direct-state' && e.at > cutAt)
    // The replacement attempt runs through a new, open relay: Wi-Fi is back.
    const down = await missed(parent, cutAt, cutAt + 4000)
    await playing(parent, 'direct')
    const events = (await eventsOf(parent)).filter(e => e.at > cutAt)
    const back = events.findLast(e => e.name === 'path' && e.to === 'direct').at
    await wait(Math.max(0, back + 1500 - Date.now()))
    if (process.env.EVENTS) console.log((await parent.evaluate(() => window.demo.heard)).filter(h => Math.abs(h.at - back) < 900).map(h => `${h.at - back}:${h.slot}`).join(' '))
    const up = await missed(parent, back - 500, back + 800)
    console.log(standby, JSON.stringify({
      switchedAfterMs: events.find(e => e.name === 'path').at - cutAt,
      missedMs: down.missedMs, silenceMs: down.silenceMs,
      iceNoticedAfterMs: states[0] ? states[0].at - cutAt : null,
      returnMissedMs: up.missedMs, returnSilenceMs: up.silenceMs, video: video === '1'
    }))
  }
  if (process.env.EVENTS) console.log(await eventsOf(parent), await eventsOf(nursery))
} finally { await kit.stop() }
