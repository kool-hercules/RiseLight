import { directRate, eventsOf, missed, pair, playing, start, wait } from './harness.mjs'
const kit = await start(18100)
try {
  const { nursery, parent } = await pair(kit, 'smoke', { relay: '1', video: '1' })
  await playing(parent, 'direct').catch(async e => console.log(e.message, await eventsOf(parent), await eventsOf(nursery)))
  await wait(6000)
  console.log(await directRate(parent, 3), await parent.evaluate(() => window.demo.heard.slice(-5)))
  console.log(await missed(parent, Date.now() - 7000, Date.now() - 3000))
  console.log(await eventsOf(parent), await eventsOf(nursery))
} finally { await kit.stop() }
